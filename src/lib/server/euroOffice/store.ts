import { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import { storeDeliverable, downloadDeliverable } from "$lib/server/execution/deliverables";
import { downloadFile } from "$lib/server/files/downloadFile";
import { attachmentNamed } from "$lib/server/execution/fileVersions";
import { logger } from "$lib/server/logger";
import type { PersistedDeliverableRef } from "$lib/types/ParkedCall";

/** `tool` on the stored row of a version the editor saved: how the panel and the model tell it from a model edit. */
export const EDITOR_TOOL = "euro_office";

const MIME: Record<string, string> = {
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function officeExtension(name: string): "docx" | "xlsx" | "pptx" | null {
	const ext = name.toLowerCase().split(".").pop() ?? "";
	return ext === "docx" || ext === "xlsx" || ext === "pptx" ? ext : null;
}

export function officeMime(name: string): string {
	const ext = officeExtension(name);
	return ext ? MIME[ext] : "application/octet-stream";
}

/** The exact version's bytes from the conversation's own stores (an edit output, else an attachment). */
export async function readVersionBytes(
	conversationId: ObjectId,
	sha256: string
): Promise<{ bytes: Buffer; name: string } | null> {
	try {
		const produced = await downloadDeliverable(conversationId, sha256);
		if (produced) return { bytes: produced.buffer, name: produced.name };
	} catch (err) {
		if ((err as Error)?.name === "WithheldDeliverableError") return null;
		throw err;
	}
	try {
		const attached = await downloadFile(sha256, conversationId, { raw: true });
		if (attached.bytes) return { bytes: attached.bytes, name: attached.name };
	} catch {
		// Not an attachment of this conversation either (or withheld by a privacy rule).
	}
	return null;
}

export interface LatestVersion {
	sha256: string;
	size: number;
	tool?: string;
	derivedFromSha256?: string;
}

/** The newest stored version of a name: a restore puts an older one on top (`latestAt`). */
export async function latestVersionOf(
	conversationId: ObjectId,
	name: string
): Promise<LatestVersion | null> {
	const rows = await collections.codeExecutionOutputs
		.aggregate<LatestVersion>([
			{ $match: { conversationId, name, tool: { $ne: "mcp_app" } } },
			{ $addFields: { liveAt: { $ifNull: ["$latestAt", "$createdAt"] } } },
			{ $sort: { liveAt: -1, _id: -1 } },
			{ $limit: 1 },
			{ $project: { _id: 0, sha256: 1, size: 1, tool: 1, derivedFromSha256: 1 } },
		])
		.toArray();
	return rows[0] ?? null;
}

/** The content hash of the attachment of this name, when the file was uploaded and never edited. */
export async function attachmentShaOf(
	conversationId: ObjectId,
	name: string
): Promise<string | null> {
	const attached = await attachmentNamed(conversationId, name, undefined, true).catch(() => null);
	const file = attached?.planned.file;
	return file && file.type === "hash" ? file.value : null;
}

/**
 * Whether the file's newest version is just what the editor session on `openedSha` saved
 * (so the open editor is current), or something else wrote after it (a model edit, a restore).
 */
export function isOwnSave(latest: LatestVersion | null, openedSha: string): boolean {
	if (!latest) return true;
	if (latest.sha256 === openedSha) return true;
	return latest.tool === EDITOR_TOOL && latest.derivedFromSha256 === openedSha;
}

/**
 * Store what the editor saved as the next version of the file, on the message that holds it, and
 * record it there so the panel lists it. A version of the same bytes is not stored twice.
 */
export async function saveEditorVersion(options: {
	conversationId: ObjectId;
	userId?: ObjectId;
	messageId: string;
	name: string;
	sourceSha: string;
	bytes: Buffer;
	reason: "closed" | "forcesave";
}): Promise<{ ref: PersistedDeliverableRef; existing: boolean } | { error: string }> {
	const { conversationId, userId, messageId, name, sourceSha, bytes, reason } = options;
	const result = await storeDeliverable({
		conversationId,
		userId,
		name,
		mime: officeMime(name),
		bytes,
		derivedFrom: { sha256: sourceSha, name },
		tool: EDITOR_TOOL,
		summary: reason === "closed" ? "Edited in the editor" : "Saved from the editor",
		messageId,
	});
	if (!result.ok) return { error: result.error };
	const ref: PersistedDeliverableRef = { ...result.ref, uploaded: true };
	const runKey = `euro_office:${sourceSha.slice(0, 16)}:${ref.sha256.slice(0, 16)}`;
	await collections.codeRunFiles
		.updateOne(
			{ conversationId, messageId, runKey, fingerprint: ref.sha256 },
			{
				$set: { files: [ref] },
				$setOnInsert: {
					conversationId,
					messageId,
					runKey,
					fingerprint: ref.sha256,
					createdAt: new Date(),
				},
			},
			{ upsert: true }
		)
		.catch((err: { code?: number }) => {
			if (err?.code !== 11000) throw err;
		});
	logger.info(
		{ conversationId: conversationId.toString(), name, reason },
		"euro_office_version_saved"
	);
	return { ref, existing: result.existing === true };
}

/** What the panel needs to list a version the editor saved: the same update a run's files ride on. */
export async function recordedUpdateFor(
	conversationId: ObjectId,
	messageId: string,
	sha256: string
) {
	const record = await collections.codeRunFiles.findOne({
		conversationId,
		messageId,
		fingerprint: sha256,
	});
	return record ? { runKey: record.runKey, files: record.files } : null;
}
