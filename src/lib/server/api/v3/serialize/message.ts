/**
 * A stored message as published. Left out on purpose: `content` and `reasoning` (they are the
 * parts), stored file hashes and bytes, `generationId`, `materializedSeq` (published as
 * `eventNumber` while unfinished), `scheduledTurn`, `turnTagVersion`, `ancestors` (`parentId`),
 * the coding agent panel's `machineMessageId`, `command` and `sentBy`, the editing session of a
 * hand edit, and the values a redaction hid.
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
import { publishUpdate } from "./updates.ts";

/** A version the user deleted keeps its place and loses its content, as the web shows it. */
function withoutDeleted(parts: Part[], message: Message, pruned: ReadonlySet<string>): Part[] {
	if (pruned.size === 0) return parts;
	const gone = new Set<string>();
	let index = 0;
	return parts.map((part) => {
		if (part.type !== "artifact") return part;
		const deleted =
			pruned.has(artifactOpKey(message.id, index++)) ||
			(message.oneVersionPerTurn === true && gone.has(part.identifier ?? ""));
		if (!deleted) return part;
		gone.add(part.identifier ?? "");
		const emptied = { ...part, text: "", deleted: true };
		delete emptied.edits;
		return emptied;
	});
}

/**
 * A reply's updates, each with its place among the parts, and the builder that holds the parts.
 * Previews of calls still being written are not stored state.
 */
export async function replyUpdates(message: Message, files: FileRefs, full = false) {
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
	for (const { update, afterPart } of marks) {
		const published = await publishUpdate(update, afterPart, files, { full });
		if (published) updates.push(published);
	}
	return { reply, updates };
}

export async function publishMessage({
	message,
	parentId,
	children,
	status,
	eventNumber,
	files,
	pruned,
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
}): Promise<ApiMessage | undefined> {
	let parts: Part[] = [];
	let updates: Update[] = [];
	if (message.from === "assistant") {
		try {
			const built = await replyUpdates(message, files);
			if (eventNumber === undefined)
				built.reply.finish(status === "stopped" || status === "failed");
			parts = withoutDeleted(built.reply.parts, message, pruned);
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
	const attached = await files.ofMessage(message).catch((err) => {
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
			at: date(edit.at),
		})),
	};
	return tolerant(messageSchema, published, "message");
}
