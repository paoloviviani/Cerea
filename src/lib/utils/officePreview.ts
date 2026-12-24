import { m } from "#lib/paraglide/messages.js";
import { base } from "#lib/utils/base.ts";
import { FILE_PREVIEW_MAX_BYTES } from "./filePreview";
import type { FencePreview } from "#lib/stores/sidePane.svelte.ts";

/**
 * The browser's half of Office previews. Two ways to a preview, one pane:
 *
 * - **With a converter** the server turns the file into a PDF (made on the
 *   first view and kept, `server/office/previewStore.ts`) and
 *   `/api/v3/conversations/{id}/previews/{contentKey}` serves it; it goes through the same PDF
 *   path as any PDF.
 * - **Without one** a PowerPoint deck is drawn here, slide by slide, by
 *   pptx-glimpse (`pptxPreview.ts`), as images.
 */

/** Where the PDF preview of a chat's stored file is served, by the hash of its content. */
export function previewUrlFor(conversationId: string, sha256: string, name?: string): string {
	const query = name ? `?name=${encodeURIComponent(name)}` : "";
	return `${base}/api/v3/conversations/${encodeURIComponent(conversationId)}/previews/${sha256}${query}`;
}

/** Whether the deployment converts Office files (the layout's flag). */
export function officePreviewEnabledIn(data: unknown): boolean {
	return (data as { officePreviewEnabled?: unknown } | null)?.officePreviewEnabled === true;
}

function dataUrlOf(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result as string);
		reader.onerror = () =>
			reader.error
				? reject(reader.error)
				: reject(new Error(m["chat.uploaded.preview_unavailable"]()));
		reader.readAsDataURL(blob);
	});
}

/** The PDF the server made of a file, as bytes for pdf.js. */
export async function fetchPreviewPdfBytes(previewUrl: string): Promise<Uint8Array> {
	const res = await fetch(previewUrl);
	if (!res.ok) {
		let message = "the preview is unavailable; the download still works";
		try {
			const body = (await res.json()) as { detail?: unknown };
			if (typeof body.detail === "string" && body.detail) message = body.detail;
		} catch {
			// Not JSON: the generic sentence stands.
		}
		throw new Error(message);
	}
	const buffer = await res.arrayBuffer();
	if (buffer.byteLength > FILE_PREVIEW_MAX_BYTES) {
		throw new Error("too large to preview — download it to read the whole document");
	}
	return new Uint8Array(buffer);
}

/** The PDF the server made of a file, as a `data:` URL typed application/pdf. */
export async function fetchPreviewPdfDataUrl(previewUrl: string): Promise<string> {
	const res = await fetch(previewUrl);
	if (!res.ok) {
		let message = "the preview is unavailable; the download still works";
		try {
			const body = (await res.json()) as { detail?: unknown };
			if (typeof body.detail === "string" && body.detail) message = body.detail;
		} catch {
			// Not JSON: the generic sentence stands.
		}
		throw new Error(message);
	}
	const blob = await res.blob();
	if (blob.size > FILE_PREVIEW_MAX_BYTES) {
		throw new Error("too large to preview — download it to read the whole document");
	}
	return dataUrlOf(new Blob([blob], { type: "application/pdf" }));
}

/**
 * A PDF's own bytes as a side-pane payload: a stored file is fetched from its
 * URL, a file still in the composer comes as a Blob. Same size ceiling and
 * `data:` URL as the converted ones.
 */
export async function pdfPayloadFromSource(
	name: string,
	source: string | Blob
): Promise<FencePreview> {
	let blob: Blob;
	if (typeof source === "string") {
		const res = await fetch(source);
		if (!res.ok) throw new Error(m["chat.uploaded.gone"]());
		blob = await res.blob();
	} else {
		blob = source;
	}
	if (blob.size > FILE_PREVIEW_MAX_BYTES) {
		throw new Error(m["chat.uploaded.too_large"]());
	}
	return {
		kind: "pdf",
		title: name,
		content: await dataUrlOf(new Blob([blob], { type: "application/pdf" })),
	};
}

/** The side-pane payload for a converted file. */
export async function pdfPayloadFor(name: string, previewUrl: string): Promise<FencePreview> {
	return { kind: "pdf", title: name, content: await fetchPreviewPdfDataUrl(previewUrl) };
}

/** The side-pane payload for a deck drawn in the browser. */
export async function slidesPayloadFor(name: string, bytes: Uint8Array): Promise<FencePreview> {
	const { renderPptxPreview } = await import("./pptxPreview");
	const preview = await renderPptxPreview(bytes, { fontBase: `${base}/fonts/office` });
	return {
		kind: "slides",
		title: name,
		content: "",
		slides: preview.slides,
		note: preview.note,
		details: preview.details,
	};
}
