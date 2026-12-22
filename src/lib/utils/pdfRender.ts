/**
 * pdf.js, loaded only when a PDF is opened. The library and its worker are
 * bundled into our own build (the worker as a hashed asset served from this
 * origin), and the data files it fetches (image decoders, character maps,
 * standard fonts) are copied to `static/pdfjs/` by `scripts/sync_pdfjs.mjs`:
 * no CDN, no remote script, nothing the page's policy has to allow beyond its
 * own origin. The viewer built on top of this is `pdfViewer.ts`; see
 * docs/dev/pdf-viewer.md.
 */
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";
import { base } from "#lib/utils/base.ts";

export type PdfDocument = PDFDocumentProxy;

export type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");

let loading: Promise<PdfJs> | undefined;

export async function loadPdfJs(): Promise<PdfJs> {
	loading ??= (async () => {
		const [lib, worker] = await Promise.all([
			import("pdfjs-dist/legacy/build/pdf.mjs"),
			import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"),
		]);
		lib.GlobalWorkerOptions.workerSrc = worker.default;
		return lib;
	})();
	// A failed load (offline) must not stay cached: the next PDF tries again.
	loading.catch(() => (loading = undefined));
	return loading;
}

/**
 * Where the data files of this pdf.js version are served from (`scripts/sync_pdfjs.mjs`).
 * The version is in the path so that a cached decoder of an older release never meets a
 * newer worker.
 */
export const pdfAssetsPath = (lib: PdfJs): string => `${base}/pdfjs/${lib.version}/`;

/** Decode a `data:` URL's payload without going through fetch. */
export function dataUrlBytes(dataUrl: string): Uint8Array {
	const comma = dataUrl.indexOf(",");
	const meta = dataUrl.slice(0, comma);
	const payload = dataUrl.slice(comma + 1);
	if (!meta.includes(";base64")) return new TextEncoder().encode(decodeURIComponent(payload));
	const binary = atob(payload);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

export interface OpenPdfOptions {
	/** Destroys the document and its worker, also while it is still loading. */
	signal?: AbortSignal;
	/**
	 * The file is encrypted: call `submit` with a password to go on. Called again,
	 * with `wrong`, when the password did not open it.
	 */
	onPassword?: (submit: (password: string) => void, wrong: boolean) => void;
}

/**
 * Open a PDF from its bytes. The document takes ownership of a copy. Scripting is
 * never enabled and XFA stays off.
 */
export async function openPdf(
	bytes: Uint8Array,
	{ signal, onPassword }: OpenPdfOptions = {}
): Promise<{ doc: PdfDocument; destroy: () => Promise<void> }> {
	const lib = await loadPdfJs();
	signal?.throwIfAborted();
	const assets = new URL(pdfAssetsPath(lib), window.location.href).href;
	const task = lib.getDocument({
		data: bytes.slice(),
		enableXfa: false,
		cMapUrl: `${assets}cmaps/`,
		standardFontDataUrl: `${assets}standard_fonts/`,
		wasmUrl: `${assets}wasm/`,
		iccUrl: `${assets}iccs/`,
	});
	const destroy = () => task.destroy();
	signal?.addEventListener("abort", () => void destroy(), { once: true });
	if (onPassword) {
		task.onPassword = (submit: (password: string) => void, reason: number) =>
			onPassword(submit, reason === lib.PasswordResponses.INCORRECT_PASSWORD);
	}
	const doc = await task.promise;
	return { doc, destroy };
}
