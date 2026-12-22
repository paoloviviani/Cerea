/** Which PDFs may be edited, and sending an edited one to the server (ADR 0168). */
import { m } from "#lib/paraglide/messages.js";
import { base } from "#lib/utils/base.ts";
import type { MessageCodeExecutionOutputsUpdate } from "#lib/types/MessageUpdate.ts";
import type { PdfDocument } from "#lib/utils/pdfRender.ts";

export type PdfReadOnlyReason = "signed" | "encrypted";

const BYTE_RANGE = "/ByteRange";

/** A signature dictionary is never inside a compressed stream: its byte range is in the clear. */
function hasByteRange(bytes: Uint8Array): boolean {
	for (let at = bytes.indexOf(0x2f); at >= 0; at = bytes.indexOf(0x2f, at + 1)) {
		let i = 0;
		while (i < BYTE_RANGE.length && bytes[at + i] === BYTE_RANGE.charCodeAt(i)) i += 1;
		if (i === BYTE_RANGE.length) return true;
	}
	return false;
}

/** Why the file may only be read, or null when it may be edited. */
export async function pdfReadOnlyReason(
	doc: PdfDocument,
	bytes: Uint8Array
): Promise<PdfReadOnlyReason | null> {
	// Encrypted even when it opens with no password: an owner password alone sets this.
	const { info } = await doc.getMetadata();
	if ((info as { EncryptFilterName?: string | null }).EncryptFilterName) return "encrypted";
	if ((await doc.getSignatures())?.length || hasByteRange(bytes)) return "signed";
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

export async function savePdf(input: {
	conversationId: string;
	name: string;
	baseSha: string;
	messageId: string;
	bytes: Uint8Array;
}): Promise<PdfSaveResult> {
	const form = new FormData();
	const file = input.name.split("/").pop() || input.name;
	form.set(
		"file",
		new Blob([input.bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" }),
		file
	);
	form.set("name", input.name);
	form.set("baseSha", input.baseSha);
	form.set("messageId", input.messageId);

	let res: Response;
	try {
		res = await fetch(`${base}/conversation/${input.conversationId}/pdf-edit`, {
			method: "POST",
			body: form,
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
	if (reason === "too_large" || res.status === 413) {
		return { ok: false, message: m["chat.pdf.edit.error_too_large"]() };
	}
	return {
		ok: false,
		message: message
			? m["chat.pdf.edit.error_other"]({ message })
			: m["chat.pdf.edit.error_failed"](),
	};
}
