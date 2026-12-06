import { base } from "$app/paths";
import { runFiles } from "$lib/stores/runFiles.svelte";
import { recordRunFiles, noteLiveRunFiles } from "$lib/utils/execution/runFiles";
import { cacheFileBytes, sha256Hex } from "$lib/utils/execution/fileIdentity";
import type { PersistedDeliverableRef } from "$lib/types/ParkedCall";

export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/**
 * Store a user's edited .docx as the next version of the file they opened.
 *
 * The closest existing mechanism, not a new endpoint: the bytes go through the deliverable
 * upload every produced file uses (same name = the next version of that name, which is what
 * `doc_edit` and the conversation's file listing already treat as "the current version"), then
 * the new file is recorded on the message that holds the original, so the artifact panel
 * shows it as a new version at once and after a reload. The model reads it on its next turn
 * like any stored version.
 */
export async function saveEditedDocx(options: {
	conversationId: string;
	messageId: string;
	/** The file's name as the conversation knows it. */
	name: string;
	bytes: Uint8Array;
}): Promise<PersistedDeliverableRef> {
	const { conversationId, messageId, name, bytes } = options;
	const sha256 = await sha256Hex(bytes);
	const form = new FormData();
	form.append("file", new Blob([bytes as Uint8Array<ArrayBuffer>], { type: DOCX_MIME }), name);
	const res = await fetch(`${base}/conversation/${conversationId}/code-execution/output`, {
		method: "POST",
		body: form,
	});
	if (!res.ok) throw new Error(`upload ${res.status}`);
	const body = (await res.json()) as { files?: PersistedDeliverableRef[] };
	const stored = body.files?.find((f) => f.sha256 === sha256) ?? body.files?.[0];
	if (!stored) throw new Error("upload returned no file");
	cacheFileBytes(stored.sha256, bytes.slice());

	const runKey = `docx_edit:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
	const ref = { name: stored.name, size: stored.size, sha256: stored.sha256 };
	const update = await recordRunFiles({ conversationId, messageId, runKey, files: [ref] });
	if (update) runFiles.add(messageId, update);
	else noteLiveRunFiles(messageId, runKey, [{ ...ref, uploaded: true }]);
	return stored;
}
