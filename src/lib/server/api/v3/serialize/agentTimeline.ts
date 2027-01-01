/**
 * The frames of an agent session's timeline (`code/timelineBridge.ts`) as the published messages
 * and events (`api/v3/agentTimeline.ts`). A message is one of the engine's; its text goes through
 * the same parser and builder as a chat's reply, its updates through `publishUpdate`.
 *
 * Until a snapshot or a resume is over (`historyDone`), messages are only built, and then sent
 * whole: nothing is rebuilt from the middle of a part, and a client that applied half of it is put
 * right by the next. After that each frame says what it changed.
 */
import {
	type AgentApprovalRef,
	type AgentMessage,
	type AgentStreamEvent,
	type AgentUpdate,
} from "#lib/api/v3/agentTimeline.ts";
import type { AgentStreamUpdate, AgentUserMessageUpdate } from "#lib/types/CodeAgent.ts";
import type { Envelope, Transcript } from "#lib/types/machineProtocol.ts";
import type { MessageFile } from "#lib/types/Message.ts";
import {
	MessageElicitationUpdateType,
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageElicitationRequestUpdate,
	type MessageElicitationResolvedUpdate,
	type MessageToolCallUpdate,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { newThinkingState, snapshotToUpdates } from "#lib/server/code/machineTimeline.ts";
import type { ToolImageUrl } from "#lib/server/code/toolImages.ts";
import { base } from "#lib/utils/base.ts";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";
import type { FileRefs } from "./files.ts";
import { ReplyBuilder, type PartFrame } from "./reply.ts";
import { publishUpdate } from "./updates.ts";
import { webFile } from "./web.ts";

/** Where a picture a tool made is read, by its hash. */
export const agentImageUrl =
	(computerId: string, agentId: string): ToolImageUrl =>
	(sha256) =>
		`${base}/api/v3/agents/images?computerId=${encodeURIComponent(computerId)}&agentId=${encodeURIComponent(agentId)}&sha256=${sha256}`;

/** A session's files are not a chat's: nothing left out of an update is named by one. */
const NO_FILES: FileRefs = {
	holding: async () => ({}),
	produced: async () => ({}),
	ofMessage: async () => [],
};

export interface TimelineFrame {
	update: AgentStreamUpdate;
	/** The machine's event it was made of; none for the frames of a snapshot. */
	source?: Envelope;
}

interface Entry {
	id: string;
	role: "user" | "assistant";
	sentBy?: AgentMessage["sentBy"];
	messageId?: string;
	command?: { name: string; arguments: string };
	files?: MessageFile[];
	/** An assistant's text. */
	reply: ReplyBuilder;
	/** A user's text, by the engine's part where it is known. */
	texts: { part?: string; text: string }[];
	updates: Map<string, AgentUpdate>;
	/** More text may come. */
	open: boolean;
	/** The client has it. */
	announced: boolean;
	/** Changed while nothing was being sent. */
	dirty: boolean;
}

/** The message and part an event is about; a `message` event's frames are of earlier parts. */
function about(source: Envelope | undefined) {
	const event = source?.event;
	if (event?.kind === "part") {
		return { messageId: event.part.messageId, partId: event.part.id, role: event.part.role };
	}
	if (event?.kind === "delta") {
		return { messageId: event.messageId, partId: event.partId, role: event.role };
	}
	return undefined;
}

export class AgentTranscript {
	private entries = new Map<string, Entry>();
	private events: AgentStreamEvent[] = [];
	/** Messages are being built, not sent. */
	private replaying = true;
	/** A resume's held transcript is being built: nothing of it is sent for itself. */
	private seeding = false;
	/** The status of the session a resume replays toward. */
	private resumed: Transcript["status"] | undefined;
	private paging: { hasMore: boolean; before?: string } | undefined;
	private snapshot = false;
	private caughtUp = false;
	/** The message the last boundary named. */
	private boundary: string | undefined;
	/** The message whose thinking is open. */
	private thinkIn: string | undefined;
	private partOwner = new Map<string, string>();
	private toolOwner = new Map<string, string>();
	/** Approvals sent that belong to no message. */
	private loose = new Map<string, { said: string; web: AgentUpdate["web"] }>();
	private createdAt = new Map<string, string>();

	private readonly sessionId: string;
	private readonly web: boolean;
	/** Long tool values are left whole. */
	private readonly full: boolean;

	constructor({
		sessionId,
		web = false,
		full = false,
	}: {
		sessionId: string;
		web?: boolean;
		full?: boolean;
	}) {
		this.sessionId = sessionId;
		this.web = web;
		this.full = full;
	}

	/** Until `ready`: what is told now is not yet something to resume after. */
	get isReplaying(): boolean {
		return this.replaying;
	}

	/** When the engine's messages were made, which their frames do not say. */
	describe(messages: Transcript["messages"] | undefined): void {
		for (const { message } of messages ?? []) this.createdAt.set(message.id, message.createdAt);
	}

	/** What a resuming client holds: `held`, with the thinking open or closed as `openPart` says. */
	async seed(held: Transcript, openPart: string | null, imageUrl: ToolImageUrl): Promise<void> {
		this.resumed = held.status;
		this.seeding = true;
		// A part announced before the cursor whose text all came after it is empty here. It is not
		// on the client, and left in it would hide that the thinking before it is still open.
		const messages = held.messages.map(({ message, parts }) => ({
			message,
			parts: parts.filter((part) => !("text" in part) || part.text),
		}));
		const frames = snapshotToUpdates(
			{ ...held, messages, queued: [], usage: null, status: openPart ? "busy" : "idle" },
			imageUrl,
			this.sessionId,
			newThinkingState(true),
			true
		);
		for (const update of frames) {
			if (update.type !== "queued") await this.take({ update });
		}
		this.seeding = false;
		for (const entry of this.entries.values()) entry.dirty = false;
		this.events = [];
	}

	/** Applies frames, and answers what a client is to be told of them. */
	async apply(frames: TimelineFrame[]): Promise<AgentStreamEvent[]> {
		for (const frame of frames) await this.take(frame);
		return this.events.splice(0);
	}

	/** The messages as they are, in order. */
	messages(): AgentMessage[] {
		return [...this.entries.values()].filter(shown).map((entry) => this.published(entry));
	}

	private async take({ update, source }: TimelineFrame): Promise<void> {
		switch (update.type) {
			case "reset":
				this.entries.clear();
				this.partOwner.clear();
				this.toolOwner.clear();
				this.loose.clear();
				this.boundary = this.thinkIn = this.resumed = this.paging = undefined;
				this.replaying = this.snapshot = true;
				this.send({ event: "reset", data: {} });
				return;
			case "historyMeta":
				this.paging = { hasMore: update.hasMore, before: update.before };
				return;
			case "historyDone":
				return this.ready();
			case "messageBoundary": {
				if (source?.event.kind === "message") {
					this.createdAt.set(update.messageId, source.event.message.createdAt);
				}
				const known = this.entries.has(update.messageId);
				const entry = this.entry(update.messageId, update.role);
				this.boundary = entry.id;
				if (update.sentBy) {
					const { sessionId, title, computerId, computer } = update.sentBy;
					entry.sentBy = { agentId: sessionId, title, computerId, computer };
				}
				// An assistant's message is announced at once, so that it keeps its place.
				if (!known && entry.role === "assistant") {
					this.finish((other) => other !== entry, false);
					this.changed(entry);
				}
				return;
			}
			case "user":
				return this.user(update, source);
			case MessageUpdateType.Stream:
				return this.token(update.token, update.partId, source);
			case MessageUpdateType.Tool:
				return this.tool(update as MessageUpdate & { type: MessageUpdateType.Tool }, source);
			case MessageUpdateType.Elicitation:
				return this.approval(update);
			case MessageUpdateType.Plan: {
				const entry = this.lastAssistant();
				if (!entry) return;
				return this.upsert(entry, `plan:${update.uuid}`, update);
			}
			case MessageUpdateType.BackgroundTask: {
				const key = `backgroundTask:${update.taskId}`;
				const running =
					update.state === "running"
						? undefined
						: this.find((e) => e.updates.get(key)?.backgroundTask?.state === "running");
				const entry = running ?? this.lastAssistant() ?? this.current();
				if (!entry) return;
				const before = running?.updates.get(key)?.backgroundTask;
				return this.upsert(
					entry,
					key,
					before
						? {
								...update,
								callId: update.callId ?? before.callId,
								summary: update.summary ?? before.summary,
								text: update.text ?? before.text,
								followUp: before.followUp,
								automatic: true,
							}
						: update
				);
			}
			case "compaction": {
				const from = about(source);
				const entry = (from && this.entries.get(from.messageId)) ?? this.current();
				if (!entry) return;
				// One per message, named by it: a snapshot's frames do not say which part it was.
				return this.put(entry, `compaction:${entry.id}`, {
					type: "compaction",
					id: entry.id,
					afterPart: entry.reply.partCount,
					compaction: { status: "done" },
					...(this.web && update.auto !== undefined ? { web: { auto: update.auto } } : {}),
				});
			}
			case MessageUpdateType.TurnState: {
				if (!this.seeding) {
					const { state, serverNow, reason, retry } = update;
					this.send({ event: "state", data: { state, serverNow, reason, retry } });
				}
				const failed = update.state === "failed";
				if (!failed && !(update.state === "done" && update.reason)) {
					if (update.state === "done" && !this.seeding) this.finish(() => true, false);
					return;
				}
				const current = this.current();
				const entry = current?.role === "assistant" ? current : this.lastAssistant();
				if (!entry) return;
				// A turn that failed before writing anything has no message: the state event says
				// it, and the answer above the prompt is an earlier turn's.
				if (failed && !this.replaying && !this.seeding && this.promptedSince(entry)) return;
				await this.upsert(entry, "turnState", update);
				if (!this.seeding) this.finish((e) => e === entry, failed);
				return;
			}
			case "usage":
				this.send({ event: "usage", data: update.usage });
				return;
			case "queued":
				this.send({
					event: "queued",
					data: {
						queued: update.queued.map(({ id, text, files }) => ({ messageId: id, text, files })),
					},
				});
				return;
			case "childActivity":
				this.send({ event: "subagent", data: { agentId: update.childId } });
				return;
			case "backgroundWork":
				this.send({
					event: "background",
					data: { running: update.running, persistent: update.persistent },
				});
				return;
		}
	}

	private ready(): void {
		// A resume toward a turn that is over: nothing more comes into its messages.
		if (this.resumed && this.resumed !== "busy" && this.resumed !== "retry") {
			this.finish(() => true, this.resumed === "error");
		}
		if (this.replaying) {
			// Only the newest answer can still change, and the client may hold half of a change.
			const newest = this.lastAssistant();
			if (newest && !this.snapshot) newest.dirty = true;
			this.replaying = false;
			for (const entry of this.entries.values()) {
				if (entry.dirty && shown(entry)) this.whole(entry);
				entry.dirty = false;
			}
		}
		const paging = this.paging ?? (this.snapshot ? { hasMore: false } : undefined);
		// The web says where a whole history starts only for a computer that pages.
		const unpaged = this.web && this.snapshot && !this.paging;
		this.send({
			event: "ready",
			data: {
				hasMore: paging?.hasMore,
				before: paging?.before,
				...(unpaged ? { web: { unpaged: true } } : {}),
			},
		});
		if (!this.caughtUp) {
			this.caughtUp = true;
			this.send({ event: "caughtUp", data: {} });
		}
		this.snapshot = false;
		this.resumed = this.paging = undefined;
	}

	private send(event: AgentStreamEvent): void {
		this.events.push(event);
	}

	private entry(id: string, role: string): Entry {
		let entry = this.entries.get(id);
		if (!entry) {
			entry = {
				id,
				role: role === "user" ? "user" : "assistant",
				reply: new ReplyBuilder(),
				texts: [],
				updates: new Map(),
				open: false,
				announced: false,
				dirty: false,
			};
			this.entries.set(id, entry);
		}
		return entry;
	}

	private current(): Entry | undefined {
		return this.boundary === undefined ? undefined : this.entries.get(this.boundary);
	}

	private find(test: (entry: Entry) => boolean): Entry | undefined {
		return [...this.entries.values()].reverse().find(test);
	}

	private lastAssistant(): Entry | undefined {
		return this.find((entry) => entry.role === "assistant");
	}

	private promptedSince(entry: Entry): boolean {
		const list = [...this.entries.values()];
		return list.slice(list.indexOf(entry) + 1).some((other) => other.role === "user");
	}

	private published(entry: Entry): AgentMessage {
		return {
			id: entry.id,
			role: entry.role,
			createdAt: this.createdAt.get(entry.id),
			children: [],
			parts:
				entry.role === "user"
					? entry.texts.map(({ text }, i) => ({
							type: "text" as const,
							id: `p${i}`,
							text,
							complete: true,
						}))
					: entry.reply.parts,
			updates: [...entry.updates.values()],
			files: (entry.files ?? []).map((file) => publishedFile(file, this.web)),
			messageId: entry.messageId,
			command: entry.command,
			sentBy: entry.sentBy,
		};
	}

	private whole(entry: Entry): void {
		// What is sent whole is what the next part events build on.
		entry.reply.frames();
		entry.announced = true;
		this.send({ event: "message", data: { message: this.published(entry) } });
	}

	/** The message changed: sent whole if the client has not got it, else `frames`. */
	private changed(entry: Entry, frames: PartFrame[] = []): void {
		if (this.replaying) entry.dirty = true;
		else if (!entry.announced) this.whole(entry);
		else {
			for (const { event, data } of frames) {
				this.send({ event, data: { ...data, messageId: entry.id } } as AgentStreamEvent);
			}
		}
	}

	private parts(entry: Entry): void {
		// Until it is announced, the builder has told the client nothing.
		if (this.replaying || !entry.announced) return this.changed(entry);
		const frames = entry.reply.frames();
		if (frames.length) this.changed(entry, frames);
	}

	private finish(which: (entry: Entry) => boolean, cut: boolean): void {
		for (const entry of this.entries.values()) {
			if (!entry.open || !which(entry)) continue;
			entry.open = false;
			// A message that says it failed was cut off, whenever it comes to be closed.
			entry.reply.finish(cut || entry.updates.get("turnState")?.turnState?.state === "failed");
			this.parts(entry);
		}
	}

	/**
	 * A tool call ends the part of text before it, as in a chat's reply. Nothing else does: a plan,
	 * an ask and a background task arrive apart from the text, at a time of their own.
	 */
	private mark(entry: Entry, update: MessageToolCallUpdate): void {
		entry.reply.apply(update, "agent");
		if (entry.announced && !this.replaying) this.parts(entry);
	}

	private token(token: string, partId: string | undefined, source: Envelope | undefined): void {
		const from = about(source);
		if (from) this.partOwner.set(from.partId, from.messageId);
		const owner = partId === undefined ? undefined : this.partOwner.get(partId);
		const closing = token === THINK_CLOSE && partId === undefined;
		const id =
			(closing ? this.thinkIn : undefined) ??
			owner ??
			from?.messageId ??
			this.current()?.id ??
			this.lastAssistant()?.id;
		if (id === undefined) return;
		const entry = this.entry(id, "assistant");
		if (partId !== undefined) this.partOwner.set(partId, id);
		let text = token;
		if (closing) this.thinkIn = undefined;
		else if (partId === undefined) {
			// Thinking goes on in another message: closed where it was, opened where it is.
			if (!token.startsWith(THINK_OPEN) && this.thinkIn && this.thinkIn !== id) {
				this.write(this.entry(this.thinkIn, "assistant"), THINK_CLOSE);
				text = THINK_OPEN + token;
			}
			this.thinkIn = text.startsWith(THINK_OPEN) && text.endsWith(THINK_CLOSE) ? undefined : id;
		}
		this.write(entry, text);
	}

	private write(entry: Entry, token: string): void {
		entry.open = true;
		entry.reply.apply({ type: MessageUpdateType.Stream, token }, "agent");
		this.parts(entry);
	}

	private user(update: AgentUserMessageUpdate, source: Envelope | undefined): void {
		const from = about(source);
		const id = from?.messageId ?? this.boundary ?? update.messageId;
		if (id === undefined) return;
		const entry = this.entry(id, "user");
		const before = JSON.stringify(this.published(entry));
		entry.messageId = update.messageId ?? entry.messageId;
		entry.command = update.command ?? entry.command;
		entry.files = update.files ?? entry.files;
		if (update.text) {
			// The engine announces a message again: the same part, or the same words.
			const same =
				(from && entry.texts.find((t) => t.part === from.partId)) ||
				entry.texts.find((t) => t.text === update.text && (!from || !t.part));
			if (same) {
				same.text = update.text;
				same.part ??= from?.partId;
			} else {
				entry.texts.push({ part: from?.partId, text: update.text });
			}
		}
		if (!shown(entry)) return;
		if (JSON.stringify(this.published(entry)) === before) return;
		if (this.replaying) entry.dirty = true;
		else this.whole(entry);
	}

	private async tool(
		update: MessageUpdate & { type: MessageUpdateType.Tool },
		source: Envelope | undefined
	): Promise<void> {
		const from = about(source);
		const id =
			this.toolOwner.get(update.uuid) ??
			from?.messageId ??
			this.current()?.id ??
			this.lastAssistant()?.id;
		if (id === undefined) return;
		const entry = this.entry(id, "assistant");
		this.toolOwner.set(update.uuid, id);
		const callKey = `tool:call:${update.uuid}`;
		const endKey = `tool:end:${update.uuid}`;
		if (entry.updates.has(endKey)) return;
		if (update.subtype === MessageToolUpdateType.Call) {
			// An engine names a call before its arguments have arrived.
			if (entry.updates.has(callKey) && !Object.keys(update.call.parameters ?? {}).length) return;
			this.mark(entry, update);
			return this.upsert(entry, callKey, update);
		}
		if (!entry.updates.has(callKey)) {
			const call: MessageToolCallUpdate = {
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Call,
				uuid: update.uuid,
				call:
					update.subtype === MessageToolUpdateType.Result
						? update.result.call
						: { name: "unknown", parameters: {} },
			};
			this.mark(entry, call);
			await this.upsert(entry, callKey, call);
		}
		await this.upsert(entry, endKey, update);
	}

	private async upsert(entry: Entry, key: string, update: MessageUpdate): Promise<void> {
		const published = await publishUpdate(update, entry.reply.partCount, NO_FILES, {
			web: this.web,
			full: this.full,
		});
		if (published) this.put(entry, key, published);
	}

	/** Adds or replaces an update, and says so when it says something new. */
	private put(entry: Entry, key: string, update: AgentUpdate): void {
		const before = entry.updates.get(key);
		const next = before ? { ...update, afterPart: before.afterPart } : update;
		if (before && saying(before) === saying(next)) return;
		entry.updates.set(key, next);
		if (this.replaying || !entry.announced) this.changed(entry);
		else {
			this.send({
				event: next.type,
				data: { ...next, messageId: entry.id },
			} as AgentStreamEvent);
		}
	}

	private approval(update: MessageElicitationRequestUpdate | MessageElicitationResolvedUpdate) {
		const asked = update.subtype === MessageElicitationUpdateType.Request;
		const id = asked ? update.request.elicitationId : update.elicitationId;
		const key = `approval:${id}`;
		const holder = this.find((entry) => entry.updates.has(key));
		const loose = this.loose.get(id);
		const before =
			holder?.updates.get(key)?.approval ?? (loose ? JSON.parse(loose.said) : undefined);
		// A card is sent again when the reviewer notes something: one answered stays answered.
		if (asked && before?.state === "closed") return;
		const ref: AgentApprovalRef = asked
			? {
					id,
					state: update.request.reviewing ? "checking" : "open",
					agentId: update.request.childSessionId ?? this.sessionId,
					note: update.request.reviewNote,
				}
			: {
					id,
					state: "closed",
					agentId: before?.agentId,
					action: update.action === "decline" ? "decline" : "accept",
					note: update.note ?? before?.note,
				};
		const fields: Record<string, unknown> = { ...update };
		delete fields.type;
		// A closed one replaces the request: the web still draws the card it answered.
		if (!asked) {
			const card = holder?.updates.get(key)?.web ?? loose?.web;
			const request = card?.request ?? card?.asked;
			if (request) fields.asked = request;
		}
		const published: AgentUpdate = {
			type: "approval",
			id,
			afterPart: 0,
			approval: ref,
			...(this.web ? { web: fields } : {}),
		};
		let entry = holder;
		if (!entry && asked && !loose) {
			// The newest answer of this turn. A sub-agent may ask after the turn that started it:
			// its ask joins the last answer then.
			const newest = this.find(
				(e) => e.role === "assistant" || e.texts.length > 0 || (e.files?.length ?? 0) > 0
			);
			if (newest?.role === "assistant") entry = newest;
			else if (update.request.childSessionId) entry = this.lastAssistant();
			if (entry) published.afterPart = entry.reply.partCount;
		}
		if (entry) return this.put(entry, key, published);
		if (this.seeding) return;
		const said = JSON.stringify(ref);
		if (loose?.said === said) return;
		// Its request is kept, for the card when it is answered.
		this.loose.set(id, { said, web: published.web ?? loose?.web });
		this.send({ event: "approval", data: published });
	}
}

/** An empty user message is one the engine wrote for itself: nothing to draw. */
const shown = (entry: Entry) =>
	entry.role === "assistant" ||
	entry.texts.length > 0 ||
	(entry.files?.length ?? 0) > 0 ||
	entry.updates.size > 0;

/** An update without what differs each time it is made. */
const saying = (update: AgentUpdate) =>
	JSON.stringify(update, (key, value) =>
		key === "serverNow" || key === "version" ? undefined : value
	);

/** A file sent with a message. Its `fileId` is what `/agents/attachments/content` takes. */
function publishedFile(file: MessageFile, web: boolean): AgentMessage["files"][number] {
	return {
		fileId: file.type === "hash" ? file.value : undefined,
		name: file.name,
		mime: file.mime,
		available: true,
		withheld: file.withheld,
		pages: file.extracted?.pages || undefined,
		durationSeconds: file.audio?.durationSeconds,
		extractionError: file.extractionError?.kind,
		extractionReason: file.extractionError?.reason,
		language: file.audio?.language,
		...(web ? { web: webFile(file) } : {}),
	};
}
