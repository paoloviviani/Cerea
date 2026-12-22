/** Which PDFs may be edited, and sending an edited one to the server (ADR 0168). */
import { m } from "#lib/paraglide/messages.js";
import { base } from "#lib/utils/base.ts";
import type { MessageCodeExecutionOutputsUpdate } from "#lib/types/MessageUpdate.ts";
import type { PdfDocument } from "#lib/utils/pdfRender.ts";
import type { FileArtifactVersion } from "#lib/utils/fileArtifacts.ts";
import { hasSignatureByteRange } from "#lib/utils/pdfSignature.ts";

export type PdfReadOnlyReason = "signed" | "encrypted";

/** Why the file may only be read, or null when it may be edited. */
export async function pdfReadOnlyReason(
	doc: PdfDocument,
	bytes: Uint8Array
): Promise<PdfReadOnlyReason | null> {
	// Encrypted even when it opens with no password: an owner password alone sets this.
	const { info } = await doc.getMetadata();
	if ((info as { EncryptFilterName?: string | null }).EncryptFilterName) return "encrypted";
	if ((await doc.getSignatures())?.length || hasSignatureByteRange(bytes)) return "signed";
	return null;
}

export function readOnlyText(reason: PdfReadOnlyReason): string {
	return reason === "signed" ? m["chat.pdf.edit.signed"]() : m["chat.pdf.edit.encrypted"]();
}

export type PdfSaveResult =
	| { ok: true; unchanged: true }
	| {
			ok: true;
			unchanged: false;
			name: string;
			version: number;
			sha256: string;
			supersededVersion?: number;
			update: {
				messageId: string;
				runKey: string;
				files: MessageCodeExecutionOutputsUpdate["files"];
			};
	  }
	| { ok: false; message: string };

/**
 * The numbers to tell the user after a save: the ones the file panel shows. The server counts an
 * attachment as a version and the panel lists saved files only, so the two differ for an attached
 * PDF. `listed` is the panel's versions once the saved one is among them. `superseded` is null
 * when the other version is kept but the panel's number for it cannot be told.
 */
export function savedVersionNumbers(
	listed: readonly FileArtifactVersion[],
	saved: { sha256: string; version: number; supersededVersion?: number },
	baseSha: string
): { version: number; superseded?: number | null } {
	const at = listed.findLastIndex(
		(v) => v.sha256 === saved.sha256 || v.earlierShas?.includes(saved.sha256)
	);
	// Not listed here: the server's numbers are all there is.
	if (at < 0) {
		return { version: saved.version, superseded: saved.supersededVersion };
	}
	const version = listed[at].version;
	if (!saved.supersededVersion) return { version };
	// The other version is the one right before this save, and listed here only if it is a saved
	// file (not an attachment) that is not the one that was open.
	const before = listed[at - 1];
	const known =
		saved.supersededVersion === saved.version - 1 && !!before && before.sha256 !== baseSha;
	return { version, superseded: known ? before.version : null };
}

/** A save that gets no answer for this long is given up, so the editor is not left locked. */
export const SAVE_TIMEOUT_MS = 2 * 60 * 1000;

export async function savePdf(input: {
	conversationId: string;
	name: string;
	baseSha: string;
	messageId: string;
	/** The last answer of the branch shown, so the server looks at that branch. */
	leafId?: string;
	/** Names this save, so that sending it again after a lost answer stores nothing twice. */
	saveKey: string;
	bytes: Uint8Array;
}): Promise<PdfSaveResult> {
	const form = new FormData();
	// The store keeps a run's file in a folder under its base name.
	const file = input.name.split("/").pop() || input.name;
	form.set(
		"file",
		new Blob([input.bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" }),
		file
	);
	form.set("name", file);
	form.set("baseSha", input.baseSha);
	form.set("messageId", input.messageId);
	if (input.leafId) form.set("leafId", input.leafId);
	form.set("saveKey", input.saveKey);

	let res: Response;
	try {
		res = await fetch(`${base}/conversation/${input.conversationId}/pdf-edit`, {
			method: "POST",
			body: form,
			// Sending it again is safe: `saveKey` stores it once.
			signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
		});
	} catch {
		return { ok: false, message: m["chat.pdf.edit.error_offline"]() };
	}
	const json = (res.headers.get("content-type") ?? "").includes("json");
	// A sign-in that ended answers with the sign-in page, or with 401/403.
	if (res.status === 401 || res.status === 403 || res.redirected || (res.ok && !json)) {
		return { ok: false, message: m["chat.pdf.edit.error_signed_out"]() };
	}
	const body = json ? await res.json().catch(() => null) : null;
	if (res.ok && body) return { unchanged: false, ...body, ok: true };
	const reason = (body as { reason?: string } | null)?.reason;
	const message = (body as { message?: string } | null)?.message;
	if (reason === "signed") return { ok: false, message: m["chat.pdf.edit.signed"]() };
	if (reason === "encrypted") return { ok: false, message: m["chat.pdf.edit.encrypted"]() };
	if (reason === "storage_full")
		return { ok: false, message: m["chat.pdf.edit.error_storage_full"]() };
	if (reason === "too_large" || res.status === 413) {
		return { ok: false, message: m["chat.pdf.edit.error_too_large"]() };
	}
	if (reason === "save_running") {
		return { ok: false, message: m["chat.pdf.edit.error_save_running"]() };
	}
	if (res.status === 429) return { ok: false, message: m["chat.pdf.edit.error_busy"]() };
	if (res.status === 503) return { ok: false, message: m["chat.pdf.edit.error_failed"]() };
	if (reason === "conflict" || res.status === 409) {
		return { ok: false, message: m["chat.pdf.edit.error_conflict"]() };
	}
	if (reason === "base_missing") {
		return { ok: false, message: m["chat.pdf.edit.error_base_missing"]() };
	}
	return {
		ok: false,
		message: message
			? m["chat.pdf.edit.error_other"]({ message })
			: m["chat.pdf.edit.error_failed"](),
	};
}

/** A save's name. `crypto.randomUUID` is missing on a page served over plain http. */
export function newSaveKey(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
		byte.toString(16).padStart(2, "0")
	).join("");
}
