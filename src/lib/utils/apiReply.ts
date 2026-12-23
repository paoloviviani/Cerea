/**
 * The chat page's data from the public API (ADR 0169), in the shapes its components read: a stored
 * conversation as the page's load gives it, and a reply's event stream as `MessageUpdate`s. Both
 * are pure.
 *
 * The API gives a reply as typed parts; the components read one `content` with the marks in it and
 * place their cards by the length of the stream records before them. `writePart` puts the marks
 * back, and a record's `afterPart` becomes a length of that content.
 *
 * `web` objects are what the server gives the web interface's session alone: stored fields the
 * contract does not publish. They are laid over the published ones.
 */
import type { z } from "zod";
import type { conversationSchema } from "#lib/api/v3/conversations.ts";
import type { ApiMessage } from "#lib/api/v3/messages.ts";
import type { Part, Update } from "#lib/api/v3/replyEvents.ts";
import type { Message, MessageFile } from "#lib/types/Message.ts";
import {
	MessageReasoningUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { reconcileWithTurnState } from "#lib/utils/generationState.ts";
import type { ConversationData } from "#lib/utils/pendingConversation.ts";
import { writePart } from "#lib/utils/replyParts.ts";
import { convertLegacyConversation } from "#lib/utils/tree/convertLegacyConversation.ts";

export type ApiConversation = z.output<typeof conversationSchema>;

type Fields = Record<string, unknown>;

/** Without the keys that are undefined, which the page's own payload does not have either. */
const set = <T extends object>(value: T): T =>
	Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

const date = (value: string | undefined) => (value === undefined ? undefined : new Date(value));

/** An update as it is stored, from its published form. `text`: what a final answer says. */
function storedUpdate(update: Update, text: () => string): MessageUpdate {
	const { type, subtype, web } = update;
	const fields: Fields = { ...((update as Fields)[type] as Fields | undefined), ...web };
	// With `web`, what was cut is whole again.
	if (web) delete fields.truncated;
	// The page names a produced file by its hash, which `web` holds.
	if (type === MessageUpdateType.File) {
		delete fields.fileId;
		delete fields.versionId;
	}
	if (type === MessageUpdateType.FinalAnswer) fields.text = text();
	return set({ type, subtype, ...fields }) as unknown as MessageUpdate;
}

function storedFile(file: ApiMessage["files"][number]): MessageFile {
	const { extractionError, extractionReason, durationSeconds, language } = file;
	const audio = set({ durationSeconds, language });
	return set({
		name: file.name,
		mime: file.mime,
		type: "hash",
		value: "",
		withheld: file.withheld,
		readerModel: file.readerModel,
		readerFallback: file.readerFallback,
		extractionError: extractionError && { kind: extractionError, reason: extractionReason ?? "" },
		audio: Object.keys(audio).length ? audio : undefined,
		...(file.web as Partial<MessageFile> | undefined),
	}) as MessageFile;
}

interface WebMessage {
	redactionValues?: unknown;
	deletedParts?: Record<string, Pick<Part, "text" | "edits">>;
	routerMetadata?: Message["routerMetadata"];
	[stored: string]: unknown;
}

const unfinished = new Set(["running", "waiting", "awaiting_input"]);

/** One message as the page's components read it, without its place in the tree. */
export function storedMessage(message: ApiMessage): Message {
	const {
		redactionValues,
		deletedParts,
		routerMetadata: unrouted,
		...internal
	} = (message.web ?? {}) as WebMessage;
	const parts = message.parts.map((part) => ({ ...part, ...deletedParts?.[part.id] }));
	const written = parts.map(writePart);
	const content = written.join("");

	const updates: MessageUpdate[] = [];
	/** How much of the content the records so far cover. */
	let covered = 0;
	const cover = (count: number) => {
		const to = written.slice(0, count).reduce((sum, text) => sum + text.length, 0);
		if (to <= covered) return;
		updates.push({ type: MessageUpdateType.Stream, token: "", len: to - covered });
		covered = to;
	};
	// Reasoning sent beside the text is kept apart from it, in records of its own.
	const aside = parts.flatMap((part, index) => (part.separate ? [{ index, text: part.text }] : []));
	let next = 0;
	const reasonedBefore = (count: number) => {
		while (next < aside.length && aside[next].index < count) {
			cover(aside[next].index);
			updates.push({
				type: MessageUpdateType.Reasoning,
				subtype: MessageReasoningUpdateType.Stream,
				token: aside[next++].text,
			});
		}
	};
	for (const update of message.updates) {
		reasonedBefore(update.afterPart);
		cover(update.afterPart);
		updates.push(storedUpdate(update, () => content.slice(0, covered)));
	}
	reasonedBefore(parts.length);
	// A record of the text's length for all of it: without one, text that streams on would be
	// placed over what is already there. A finished reply with no records has none.
	const recorded = updates.length > 0 || unfinished.has(message.status ?? "");
	if (recorded) cover(parts.length);

	const stats = message.stats as Message["stats"];
	const reasoning = aside.map((part) => part.text).join("");
	return set({
		id: message.id,
		from: message.role as Message["from"],
		content,
		reasoning: reasoning || undefined,
		updates: recorded ? updates : undefined,
		files: message.files.length ? message.files.map(storedFile) : undefined,
		createdAt: date(message.createdAt),
		updatedAt: date(message.updatedAt),
		origin: message.origin as Message["origin"],
		dictated: message.dictated,
		score: message.score as Message["score"],
		routerMetadata: message.route ?? unrouted,
		stats:
			stats?.redaction && redactionValues
				? {
						...stats,
						redaction: {
							...stats.redaction,
							values: redactionValues as NonNullable<typeof stats.redaction.values>,
						},
					}
				: stats,
		oneVersionPerTurn: message.oneVersionPerTurn as true | undefined,
		artifactEdits: message.artifactEdits?.map((edit) =>
			set({ ...edit, beforeAssistant: edit.beforeAssistant as true, at: new Date(edit.at) })
		),
		...(internal as Partial<Message>),
	}) as Message;
}

/**
 * What the page's load gives for a conversation: `messages` are all pages of its messages, in the
 * order they are listed (newest first).
 */
export function storedConversation(
	conversation: ApiConversation,
	messages: ApiMessage[]
): ConversationData {
	const oldestFirst = [...messages].reverse();
	const parents = new Map(oldestFirst.map((message) => [message.id, message.parentId]));
	const ancestors = (id: string) => {
		const found: string[] = [];
		// Bounded, so that stored data that loops cannot.
		for (let up = parents.get(id); up && found.length < parents.size; up = parents.get(up)) {
			found.push(up);
		}
		return found.reverse();
	};

	let stored = oldestFirst.map(storedMessage);
	let rootMessageId = conversation.rootMessageId;
	if (rootMessageId) {
		stored = stored.map((message, i) => ({
			...message,
			ancestors: ancestors(message.id),
			children: oldestFirst[i].children,
		}));
	} else {
		// A chat from before branches is made into a tree as the old load made it.
		({ messages: stored, rootMessageId } = convertLegacyConversation({
			messages: stored,
			rootMessageId,
			preprompt: conversation.systemPrompt,
		}));
	}

	const { reply, plan } = conversation;
	const turnState: ConversationData["turnState"] = reply
		? set({
				messageId: reply.messageId,
				status: reply.status as NonNullable<ConversationData["turnState"]>["status"],
				serverNow: Date.parse(reply.serverNow),
				until: reply.until ? Date.parse(reply.until) : undefined,
				reason: reply.reason || undefined,
				error: reply.error || undefined,
			})
		: undefined;

	return set({
		messages: stored.map((message) => reconcileWithTurnState(message, turnState)),
		title: conversation.title,
		model: conversation.model,
		modelId: conversation.model,
		id: conversation.id,
		updatedAt: new Date(conversation.updatedAt),
		preprompt: conversation.systemPrompt,
		rootMessageId,
		projectDefaults: conversation.projectDefaults,
		knowledgeBases: conversation.knowledgeBases,
		webSearch: conversation.webSearch ?? undefined,
		toolApprovalOverride: conversation.toolApproval as ConversationData["toolApprovalOverride"],
		reasoningEffort: conversation.reasoningEffort as ConversationData["reasoningEffort"],
		projectId: conversation.projectId ?? undefined,
		projectName: conversation.projectName ?? undefined,
		plan: plan && ({ ...plan, updatedAt: new Date(plan.updatedAt) } as ConversationData["plan"]),
		prunedArtifactVersions: (conversation.web as { prunedArtifactVersions?: string[] } | undefined)
			?.prunedArtifactVersions,
		archivedSubAgents: conversation.archivedSubAgents,
		deletedSubAgents: conversation.deletedSubAgents,
		turnState,
	}) as ConversationData;
}

export interface LiveUpdate {
	update: MessageUpdate;
	/** The number of the event that completed it: follow again from the last one seen. */
	seq?: number;
}

interface LivePart extends Part {
	id: string;
}

/**
 * A reply's event stream as the updates `consumeMessageUpdates` takes, for a message as
 * `storedMessage` (or an earlier stream) left it. The first events give the parts again from the
 * start, so only what differs from what the message holds comes out; where text already there
 * changed, a stream update says from where it is replaced (`replaceFrom`).
 */
export function liveReply(message: Pick<Message, "content" | "reasoning">) {
	let content = message.content;
	let reasoned = message.reasoning?.length ?? 0;
	const parts: LivePart[] = [];

	/** `whole`: the parts are all there, so that text which got shorter is cut. */
	function text(whole: boolean): MessageUpdate[] {
		const next = parts.map(writePart).join("");
		if (next === content) return [];
		if (next.startsWith(content)) {
			const token = next.slice(content.length);
			content = next;
			return [{ type: MessageUpdateType.Stream, token }];
		}
		// Still being given again.
		if (!whole && content.startsWith(next)) return [];
		let same = 0;
		while (same < next.length && next[same] === content[same]) same++;
		content = next;
		return [{ type: MessageUpdateType.Stream, token: next.slice(same), replaceFrom: same }];
	}

	function reasoning(): MessageUpdate[] {
		const all = parts.map((part) => (part.separate ? part.text : "")).join("");
		if (all.length <= reasoned) return [];
		const token = all.slice(reasoned);
		reasoned = all.length;
		return [
			{ type: MessageUpdateType.Reasoning, subtype: MessageReasoningUpdateType.Stream, token },
		];
	}

	function read(name: string, data: Fields): MessageUpdate[] {
		switch (name) {
			case "partReset":
				parts.length = data.from as number;
				return [];
			case "partStart":
				parts[data.index as number] = { ...(data.part as LivePart), text: "", complete: false };
				return [];
			case "partDelta":
			case "partEnd": {
				const part = parts.find((p) => p.id === data.id);
				if (!part) return [];
				if (name === "partDelta") part.text += data.text as string;
				else {
					part.complete = data.complete as boolean;
					part.edits = data.edits as Part["edits"];
				}
				return reasoning();
			}
			case "draft": {
				const type = data.type as string;
				return [{ type, ...(data[type] as Fields) } as unknown as MessageUpdate];
			}
			case "end":
			case "events_expired":
				return [];
			default:
				return [storedUpdate(data as unknown as Update, () => content)];
		}
	}

	return {
		/** One event of the stream: its name, its data and, where it has one, its number. */
		push(name: string, data: unknown, seq?: number): LiveUpdate[] {
			const part = name.startsWith("part");
			// What is not a part comes after all the parts before it, as does the last frame of a
			// numbered event.
			const before = part || name === "events_expired" ? [] : text(name !== "draft");
			const own = read(name, data as Fields);
			const after = part ? text(seq !== undefined) : [];
			const updates: LiveUpdate[] = [...before, ...own, ...after].map((update) => ({ update }));
			const last = updates.at(-1);
			if (last && seq !== undefined) last.seq = seq;
			return updates;
		},
	};
}
