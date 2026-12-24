import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { downloadFile, storedSizes } from "#lib/server/files/downloadFile.ts";
import { branchOf, onBranch, type Branch } from "#lib/server/execution/fileVersions.ts";
import { checkAttachmentCaps, planAttachments } from "#lib/utils/execution/attachmentNames.ts";
import type { MessageFile } from "#lib/types/Message.ts";
import { APP_SAVED_NAME } from "#lib/utils/appEditTool.ts";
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
 * Once a save from the user's own app is among an attachment's versions, the attachment's name
 * holds the current stored version, whichever tool made it, within the same caps. If a privacy rule
 * withheld that one, the newest readable stored version; the attachment's own bytes only while the
 * attachment itself is current. The text extracted from the old bytes is left out then. This holds
 * after the app's version itself is gone (`APP_SAVED_NAME`).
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
	const stage = (name: string, sha: string, attachment: StageFile["attachment"]) => {
		staged.push({
			name,
			attachment,
			identity: `hash:${sha}`,
			async load() {
				const file = await downloadFile(sha, conversationId);
				return new Uint8Array(Buffer.from(file.value, "base64"));
			},
		});
	};
	for (const entry of plan) {
		const newer = saved.get(entry.file.value);
		if (newer === null) continue;
		if (newer) {
			if (checkAttachmentCaps(total, newer.size) !== "ok") continue;
			total += newer.size;
			staged.push({
				name: entry.name,
				identity: `output:${newer.sha256}`,
				attachment: { hash: entry.file.value },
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
		stage(entry.name, entry.file.value, { hash: entry.file.value });
		const text = entry.file.extracted?.value;
		const textSize = text ? sizes.get(text) : undefined;
		if (
			entry.textName &&
			text &&
			textSize !== undefined &&
			checkAttachmentCaps(total, textSize) === "ok"
		) {
			total += textSize;
			stage(entry.textName, text, { hash: entry.file.value, text: true });
		}
	}
	return staged;
}

/**
 * By an attachment's hash, for names an app has saved on the branch: the stored version to hold in
 * its place, or null when none can be read. No entry where the attachment itself is current.
 */
async function savedOverAttachments(conversationId: ObjectId, branch: Branch | undefined) {
	const rows = await collections.codeExecutionOutputs
		.find({ conversationId, ...APP_SAVED_NAME })
		.project<{ name: string; messageIds?: string[] }>({ name: 1, messageIds: 1 })
		.toArray();
	const replaced = new Map<string, { sha256: string; size: number } | null>();
	const names = new Set(rows.filter((row) => onBranch(row, branch)).map((row) => row.name));
	if (names.size === 0) return replaced;
	const { listFileVersions } =
		await import("#lib/server/textGeneration/builtinTools/conversationFiles.ts");
	for (const name of names) {
		const listing = await listFileVersions(conversationId, name, branch, true);
		const current = listing?.versions.find((v) => v.current);
		if (!listing?.attachment || current?.origin !== "output") continue;
		const newestFirst = listing.versions
			.filter((v) => v.origin === "output" && v !== current)
			.sort((a, b) => (b.becameCurrentAt ?? 0) - (a.becameCurrentAt ?? 0));
		let held: { sha256: string; size: number } | null = null;
		for (const { sha256 } of [current, ...newestFirst]) {
			const withheld = await collections.codeExecutionOutputs.findOne(
				{ conversationId, sha256, withheld: { $exists: true } },
				{ projection: { _id: 1 } }
			);
			if (withheld) continue;
			const row = await collections.codeExecutionOutputs.findOne(
				{ conversationId, name, sha256 },
				{ projection: { size: 1, sideVersion: 1 } }
			);
			// A version kept beside the file is never what stands in for the current one.
			if (!row || (row.sideVersion && sha256 !== current.sha256)) continue;
			held = { sha256, size: row.size };
			break;
		}
		replaced.set(listing.attachment.file.value, held);
	}
	return replaced;
}
