/**
 * A stored message as published. Left out on purpose: `content` and `reasoning` (they are the
 * parts), `ancestors` (`parentId`) and the editing session of a hand edit. Stored file hashes,
 * `generationId`, `materializedSeq` (published as `eventNumber` while unfinished), the values a
 * redaction hid and other internal records are for the web interface's session alone (`web.ts`).
 */
import { messageSchema, type ApiMessage } from "#lib/api/v3/messages.ts";
import type { Part, Update } from "#lib/api/v3/replyEvents.ts";
import { logger } from "#lib/server/logger.ts";
import { artifactOpKey } from "#lib/utils/artifacts.ts";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";
import type { FileRefs } from "./files.ts";
import { ReplyBuilder } from "./reply.ts";
import type { ReplyStatus } from "./status.ts";
import { tolerant } from "./tolerant.ts";
import { callArguments, publishUpdate } from "./updates.ts";
import { webMessage } from "./web.ts";

/**
 * A version the user deleted keeps its place and loses its content, as the web shows it. What it
 * held goes into `taken`: later updates of the artifact are made from it.
 */
function withoutDeleted(
	parts: Part[],
	message: Message,
	pruned: ReadonlySet<string>,
	taken: Record<string, Pick<Part, "text" | "edits">>,
	texts: ReadonlyMap<string, string>,
	/** The reply is over: an update cut short stays as it is. */
	over: boolean
): Part[] {
	if (pruned.size === 0) return parts;
	const gone = new Set<string>();
	let index = 0;
	return parts.map((part) => {
		if (part.type !== "artifact") return part;
		const key = artifactOpKey(message.id, index++);
		const deleted =
			pruned.has(key) || (message.oneVersionPerTurn === true && gone.has(part.identifier ?? ""));
		if (!deleted) {
			const whole = part.complete || over ? texts.get(key) : undefined;
			return whole === undefined ? part : { ...part, whole };
		}
		gone.add(part.identifier ?? "");
		taken[part.id] = { text: part.text, edits: part.edits };
		const emptied = { ...part, text: "", deleted: true };
		delete emptied.edits;
		return emptied;
	});
}

/**
 * A reply's updates, each with its place among the parts, and the builder that holds the parts.
 * Previews of calls still being written are not stored state.
 */
export async function replyUpdates(message: Message, files: FileRefs, full = false, web = false) {
	const marks: Array<{ update: MessageUpdate; afterPart: number }> = [];
	const reply = ReplyBuilder.fromStored(message, (update, afterPart) => {
		if (
			update.type !== MessageUpdateType.ArtifactDraft &&
			update.type !== MessageUpdateType.ToolDraft
		) {
			marks.push({ update, afterPart });
		}
	});
	const updates: Update[] = [];
	const calls = callArguments(message.updates);
	for (const { update, afterPart } of marks) {
		const published = await publishUpdate(update, afterPart, files, { full, web, calls });
		if (published) updates.push(published);
	}
	return { reply, updates, calls };
}

export async function publishMessage({
	message,
	parentId,
	children,
	status,
	eventNumber,
	files,
	pruned,
	textsOnDeleted = new Map(),
	web = false,
}: {
	message: Message;
	parentId: string | undefined;
	children: string[];
	/** For a reply. */
	status: ReplyStatus | undefined;
	/** For an unfinished reply. */
	eventNumber: number | undefined;
	files: FileRefs;
	pruned: ReadonlySet<string>;
	/** `textsOnDeleted` of the chat (`keptVersions.ts`). */
	textsOnDeleted?: ReadonlyMap<string, string>;
	/** For the web interface's session: add its `web` objects. */
	web?: boolean;
}): Promise<ApiMessage | undefined> {
	let parts: Part[] = [];
	let updates: Update[] = [];
	const deleted: Record<string, Pick<Part, "text" | "edits">> = {};
	if (message.from === "assistant") {
		try {
			const built = await replyUpdates(message, files, false, web);
			if (eventNumber === undefined)
				built.reply.finish(status === "stopped" || status === "failed");
			parts = withoutDeleted(
				built.reply.parts,
				message,
				pruned,
				deleted,
				textsOnDeleted,
				eventNumber === undefined
			);
			updates = built.updates;
		} catch (err) {
			logger.warn({ err }, "api: a stored reply cannot be read");
			if (message.content.trim()) {
				parts = [{ type: "text", id: "p0", text: message.content, complete: true }];
			}
		}
	} else if (message.content?.trim()) {
		parts = [{ type: "text", id: "p0", text: message.content, complete: true }];
	}

	const date = (value: Date | string | undefined) => {
		const read = value ? new Date(value) : undefined;
		return read && !Number.isNaN(read.getTime()) ? read.toISOString() : undefined;
	};
	const attached = await files.ofMessage(message, { web }).catch((err) => {
		logger.warn({ err }, "api: a message's files cannot be read");
		return [];
	});
	const published = {
		id: message.id,
		parentId,
		children,
		role: message.from,
		createdAt: date(message.createdAt),
		updatedAt: date(message.updatedAt),
		parts,
		updates,
		files: attached,
		status,
		eventNumber,
		origin: message.origin ?? undefined,
		dictated: message.dictated ?? undefined,
		unseenLinks: message.unseenLinks ?? undefined,
		score: message.score ?? undefined,
		route: message.routerMetadata?.model
			? {
					route: message.routerMetadata.route ?? "",
					model: message.routerMetadata.model,
					provider: message.routerMetadata.provider ?? undefined,
				}
			: undefined,
		stats: message.stats ?? undefined,
		oneVersionPerTurn: message.oneVersionPerTurn,
		artifactEdits: message.artifactEdits?.map((edit) => ({
			id: edit.id,
			identifier: edit.identifier,
			content: edit.content,
			beforeAssistant: edit.beforeAssistant,
			branchId: edit.branchId,
			at: date(edit.at),
		})),
		web: web
			? webMessage(
					message,
					Object.keys(deleted).length ? deleted : undefined,
					eventNumber !== undefined
				)
			: undefined,
	};
	return tolerant(messageSchema, published, "message");
}
