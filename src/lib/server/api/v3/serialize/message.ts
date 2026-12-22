/**
 * A stored message as published. Left out on purpose: `content` and `reasoning` (they are the
 * parts), stored file hashes and bytes, `generationId`, `materializedSeq` (published as
 * `eventNumber` while unfinished), `scheduledTurn`, `turnTagVersion`, `ancestors` (`parentId`),
 * the coding agent panel's `machineMessageId`, `command` and `sentBy`, the editing session of a
 * hand edit, and the values a redaction hid.
 */
import { messageSchema, type ApiMessage } from "#lib/api/v3/messages.ts";
import { turnStatsSchema, type Part, type Update } from "#lib/api/v3/events.ts";
import { artifactOpKey } from "#lib/utils/artifacts.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";
import type { FileRefs } from "./files.ts";
import { ReplyBuilder } from "./reply.ts";
import type { ReplyStatus } from "./status.ts";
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
			(message.oneVersionPerTurn === true && gone.has(part.identifier));
		if (!deleted) return part;
		gone.add(part.identifier);
		const emptied = { ...part, text: "", deleted: true };
		delete emptied.edits;
		return emptied;
	});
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
}): Promise<ApiMessage> {
	let parts: Part[] = [];
	const updates: Update[] = [];
	if (message.from === "assistant") {
		const marks: Array<Parameters<typeof publishUpdate>> = [];
		const reply = ReplyBuilder.fromStored(message, (update, afterPart) => {
			// Previews of calls still being written are not stored state.
			if (
				update.type !== MessageUpdateType.ArtifactDraft &&
				update.type !== MessageUpdateType.ToolDraft
			) {
				marks.push([update, afterPart, files]);
			}
		});
		if (eventNumber === undefined) reply.finish(status === "stopped" || status === "failed");
		parts = withoutDeleted(reply.parts, message, pruned);
		for (const mark of marks) {
			const published = await publishUpdate(...mark);
			if (published) updates.push(published);
		}
	} else if (message.content?.trim()) {
		parts = [{ type: "text", id: "p0", text: message.content, complete: true }];
	}

	const stats = message.stats ? turnStatsSchema.safeParse(message.stats) : undefined;
	const date = (value: Date | string | undefined) =>
		value ? new Date(value).toISOString() : undefined;
	return messageSchema.parse({
		id: message.id,
		parentId,
		children,
		role: message.from,
		createdAt: date(message.createdAt),
		updatedAt: date(message.updatedAt),
		parts,
		updates,
		files: await files.ofMessage(message),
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
		stats: stats?.success ? stats.data : undefined,
		oneVersionPerTurn: message.oneVersionPerTurn,
		artifactEdits: message.artifactEdits?.map((edit) => ({
			id: edit.id,
			identifier: edit.identifier,
			content: edit.content,
			beforeAssistant: edit.beforeAssistant,
			at: new Date(edit.at).toISOString(),
		})),
	});
}
