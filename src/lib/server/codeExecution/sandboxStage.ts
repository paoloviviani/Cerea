import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { downloadFile, storedSizes } from "#lib/server/files/downloadFile.ts";
import { branchOf, type Branch } from "#lib/server/execution/fileVersions.ts";
import { checkAttachmentCaps, planAttachments } from "#lib/utils/execution/attachmentNames.ts";
import type { MessageFile } from "#lib/types/Message.ts";
import { APP_SAVED } from "#lib/utils/appEditTool.ts";
import type { StageFile } from "./sandboxSessions";

/**
 * What a conversation's sandbox should hold in /mnt/data: the attachments the browser's mounter
 * would mount, by the same plan (`planAttachments`, the same names and the same caps), so the
 * path the model was told is the path on disk.
 *
 * Never a file a privacy rule withheld (#193): the plan skips a file the message marks withheld,
 * and `downloadFile` refuses any stored entry carrying a withholding, so a file never reaches the
 * sandbox by either door. Bytes are read only when a file is first staged (`load` is lazy).
 *
 * Where a save from the user's own app replaced an attachment, the current saved version is staged
 * under the attachment's name, within the same caps and only if no privacy rule withheld it. The
 * text extracted from the old bytes is left out then.
 *
 * Not staged yet: files the document tools produced (the browser mounts those too).
 */
export async function attachmentsToStage(
	conversationId: ObjectId,
	messageId?: string
): Promise<StageFile[]> {
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { messages: 1, createdAt: 1 } }
	);
	const branch = await branchOf(conversationId, messageId);
	const fallback = conversation?.createdAt ?? new Date(0);
	const files: Array<MessageFile & { sentAt: number }> = (conversation?.messages ?? [])
		.filter((message) => !branch || branch.has(message.id))
		.flatMap((message) =>
			(message.files ?? []).map((file) => ({
				...file,
				sentAt: (message.createdAt ?? fallback).getTime(),
			}))
		);
	const plan = planAttachments(files).filter((entry) => entry.file.type === "hash");
	if (plan.length === 0) return [];

	const hashes = plan.flatMap((entry) =>
		entry.file.extracted ? [entry.file.value, entry.file.extracted.value] : [entry.file.value]
	);
	const sizes = await storedSizes(hashes, conversationId);
	const saved = await savedOverAttachments(conversationId, branch);

	const staged: StageFile[] = [];
	let total = 0;
	const stage = (name: string, sha: string) => {
		staged.push({
			name,
			identity: `hash:${sha}`,
			async load() {
				const file = await downloadFile(sha, conversationId);
				return new Uint8Array(Buffer.from(file.value, "base64"));
			},
		});
	};
	for (const entry of plan) {
		const newer = saved.get(entry.file.value);
		if (newer) {
			if (checkAttachmentCaps(total, newer.size) !== "ok") continue;
			total += newer.size;
			staged.push({
				name: entry.name,
				identity: `output:${newer.sha256}`,
				async load() {
					const { downloadDeliverable } = await import("#lib/server/execution/deliverables.ts");
					const file = await downloadDeliverable(conversationId, newer.sha256);
					if (!file) throw new Error("the saved version is gone");
					return new Uint8Array(file.buffer);
				},
			});
			continue;
		}
		const size = sizes.get(entry.file.value);
		// A file with no stored size cannot be fetched; one over a cap is left out, as in the browser.
		if (size === undefined || checkAttachmentCaps(total, size) !== "ok") continue;
		total += size;
		stage(entry.name, entry.file.value);
		const text = entry.file.extracted?.value;
		const textSize = text ? sizes.get(text) : undefined;
		if (
			entry.textName &&
			text &&
			textSize !== undefined &&
			checkAttachmentCaps(total, textSize) === "ok"
		) {
			total += textSize;
			stage(entry.textName, text);
		}
	}
	return staged;
}

/**
 * By an attachment's hash: the stored version that is current in its place and that the user saved
 * from their own app.
 */
async function savedOverAttachments(conversationId: ObjectId, branch: Branch | undefined) {
	const rows = await collections.codeExecutionOutputs
		.find({ conversationId, ...APP_SAVED })
		.project<{ name: string; sha256: string; size: number }>({ name: 1, sha256: 1, size: 1 })
		.toArray();
	const replaced = new Map<string, { sha256: string; size: number }>();
	if (rows.length === 0) return replaced;
	const { listFileVersions } =
		await import("#lib/server/textGeneration/builtinTools/conversationFiles.ts");
	for (const name of new Set(rows.map((row) => row.name))) {
		const listing = await listFileVersions(conversationId, name, branch, true);
		const current = listing?.versions.find((v) => v.current);
		if (!listing?.attachment || current?.origin !== "output") continue;
		const row = rows.find((r) => r.name === name && r.sha256 === current.sha256);
		if (!row) continue;
		const withheld = await collections.codeExecutionOutputs.findOne(
			{ conversationId, sha256: row.sha256, withheld: { $exists: true } },
			{ projection: { _id: 1 } }
		);
		if (!withheld) replaced.set(listing.attachment.file.value, row);
	}
	return replaced;
}
