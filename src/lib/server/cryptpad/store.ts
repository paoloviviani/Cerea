import { Binary, type ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import { logger } from "$lib/server/logger";
import {
	latestVersionOf,
	officeExtension,
	officeMime,
	readVersionBytes,
	saveEditorVersion,
} from "$lib/server/euroOffice/store";

/** The biggest autosave kept as a working copy (the deliverable limit's order of magnitude). */
export const MAX_WORKING_COPY_BYTES = 12 * 1024 * 1024;

/** A zip (every .docx, .xlsx and .pptx is one). */
export function looksLikeOfficeZip(bytes: Buffer): boolean {
	return bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

/**
 * Keep the newest autosave of `name` as its working copy (replacing the last one). Not a version:
 * see `commitWorkingCopy`.
 */
export async function putWorkingCopy(options: {
	conversationId: ObjectId;
	userId?: ObjectId;
	name: string;
	sourceSha: string;
	messageId: string;
	bytes: Buffer;
}): Promise<void> {
	const { conversationId, userId, name, sourceSha, messageId, bytes } = options;
	await collections.cryptpadWorkingCopies.updateOne(
		{ conversationId, name },
		{
			$set: {
				sourceSha,
				messageId,
				...(userId ? { userId } : {}),
				bytes: new Binary(bytes),
				size: bytes.length,
				updatedAt: new Date(),
			},
			$setOnInsert: { conversationId, name },
		},
		{ upsert: true }
	);
}

/** The working copy of `name`, or null. */
export async function getWorkingCopy(conversationId: ObjectId, name: string) {
	const row = await collections.cryptpadWorkingCopies.findOne({ conversationId, name });
	return row ? { ...row, buffer: Buffer.from(row.bytes.buffer) } : null;
}

/**
 * The bytes to open for `sha`: the working copy when an editing session on that very version left
 * one (a reopened file, or a pad whose key was lost, continues from the user's last autosave), else
 * the stored version.
 */
export async function bytesToOpen(
	conversationId: ObjectId,
	name: string,
	sha: string
): Promise<{ bytes: Buffer; fromWorkingCopy: boolean } | null> {
	const copy = await getWorkingCopy(conversationId, name);
	if (copy && copy.sourceSha === sha) return { bytes: copy.buffer, fromWorkingCopy: true };
	const stored = await readVersionBytes(conversationId, sha);
	return stored ? { bytes: stored.bytes, fromWorkingCopy: false } : null;
}

/**
 * Turn the working copy into a version (one per editing session, not per autosave) and drop it.
 * Called when the pane closes the editor and before the model reads or edits the file, so the
 * model works on the user's latest autosave. Returns whether a new version was stored.
 */
export async function commitWorkingCopy(
	conversationId: ObjectId,
	name: string
): Promise<"committed" | "unchanged"> {
	if (!officeExtension(name)) return "unchanged";
	const copy = await getWorkingCopy(conversationId, name);
	if (!copy) return "unchanged";
	const latest = await latestVersionOf(conversationId, name);
	// The version the session was opened on has since been superseded by something that is not this
	// session's own save (a model edit, a restore): the working copy is stale; keep it out of history.
	const stale =
		latest && latest.sha256 !== copy.sourceSha && latest.derivedFromSha256 !== copy.sourceSha;
	if (!stale) {
		const saved = await saveEditorVersion({
			conversationId,
			userId: copy.userId,
			messageId: copy.messageId,
			name,
			sourceSha: copy.sourceSha,
			bytes: copy.buffer,
			reason: "closed",
		});
		if ("error" in saved) {
			logger.warn({ name, error: saved.error }, "cryptpad_commit_failed");
			return "unchanged";
		}
		await collections.cryptpadWorkingCopies.deleteOne({ _id: copy._id });
		return saved.existing ? "unchanged" : "committed";
	}
	await collections.cryptpadWorkingCopies.deleteOne({ _id: copy._id });
	logger.info({ name }, "cryptpad_working_copy_dropped_stale");
	return "unchanged";
}

export { officeMime };
