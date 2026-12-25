import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import type { ArtifactEdit } from "#lib/types/Message.ts";

/**
 * A user's hand edits of text artifacts live in their own collection (`ArtifactEditRow`), not on
 * the messages: a turn saves `messages` wholesale and would overwrite an edit pushed while it runs.
 * Everything that reads a conversation's messages to build artifacts adds them back here.
 */
export async function artifactEditsOf(
	conversationId: ObjectId
): Promise<Map<string, ArtifactEdit[]>> {
	const rows = await collections.artifactEdits
		.find({ conversationId })
		.sort({ at: 1, _id: 1 })
		.toArray();
	const byMessage = new Map<string, ArtifactEdit[]>();
	for (const row of rows) {
		const list = byMessage.get(row.messageId) ?? [];
		list.push({
			id: row.id,
			identifier: row.identifier,
			content: row.content,
			at: row.at,
			...(row.session ? { session: row.session } : {}),
			...(row.branchId ? { branchId: row.branchId } : {}),
			...(row.beforeAssistant ? { beforeAssistant: true as const } : {}),
		});
		byMessage.set(row.messageId, list);
	}
	return byMessage;
}

/** The messages with their conversation's hand edits as `artifactEdits` (messages are not changed in place). */
export async function withArtifactEdits<M extends { id?: string }>(
	conversationId: ObjectId,
	messages: M[]
): Promise<Array<M & { artifactEdits?: ArtifactEdit[] }>> {
	const edits = await artifactEditsOf(conversationId);
	if (edits.size === 0) return messages;
	return messages.map((message) => {
		const mine = message.id ? edits.get(message.id) : undefined;
		return mine ? { ...message, artifactEdits: mine } : message;
	});
}

/** The conversations' edits are gone with them. */
export async function deleteArtifactEdits(conversationIds: ObjectId[]): Promise<void> {
	if (conversationIds.length === 0) return;
	await collections.artifactEdits.deleteMany({ conversationId: { $in: conversationIds } });
}
