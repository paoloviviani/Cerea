/**
 * The React island of the Word editor (spike: @docx-editor.dev, Apache-2.0 core + react
 * packages only; nothing from its Pro packages is imported). React, the editor and its
 * stylesheet live in this module and nothing else, and the module is only ever reached
 * through `import()` from `DocxEditIsland.svelte`, so none of it loads until a user presses
 * Edit. The styles it brings are scoped by the editor to `.docx-editor`.
 *
 * The editor draws its own text, so it measures with font bytes, not CSS: the open fonts
 * the Office preview already serves (`static/fonts/office`, metric-compatible with Calibri,
 * Arial, Times New Roman and Courier New) are mapped to the Office names. Nothing is
 * fetched from a third party: no Google Fonts resolver, no packaged-fonts bundle.
 */
import { unzipSync, strFromU8 } from "fflate";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { DocxEditor, type DocxEditorRef } from "@docx-editor.dev/react";
import { customFonts } from "@docx-editor.dev/core/editor";
import "@docx-editor.dev/core/styles/editor.css";

export interface DocxEditorHandle {
	/** The edited document as a .docx, or null when the editor is not ready. */
	save(): Promise<Uint8Array | null>;
	destroy(): void;
}

export interface MountOptions {
	bytes: Uint8Array;
	title: string;
	/** Directory the open fonts are served from, e.g. `${base}/fonts/office`. */
	fontBase: string;
	author?: string;
	/** Interface language of the editor's own controls (Italian or English). */
	locale: string;
	dark: boolean;
	onChange: () => void;
	onReady: () => void;
	/** The editor refused the file (damaged, or not a Word document). */
	onOpenFailed: () => void;
	/** The editor's own File > Save (and Ctrl+S) asks the host to save. */
	onSaveRequest: () => void;
}

const STYLES = ["Regular", "Bold", "Italic", "BoldItalic"] as const;
const STYLE_OF = {
	Regular: { weight: 400, style: "normal" },
	Bold: { weight: 700, style: "normal" },
	Italic: { weight: 400, style: "italic" },
	BoldItalic: { weight: 700, style: "italic" },
} as const;

/** Office family -> the open file family that stands in for it. */
const FAMILY_FILES: Record<string, string> = {
	Calibri: "Carlito",
	"Calibri Light": "Carlito",
	Aptos: "Carlito",
	Cambria: "LiberationSerif",
	Georgia: "LiberationSerif",
	"Times New Roman": "LiberationSerif",
	Arial: "LiberationSans",
	Verdana: "LiberationSans",
	Tahoma: "LiberationSans",
	"Segoe UI": "LiberationSans",
	"Courier New": "LiberationMono",
	Consolas: "LiberationMono",
};

/** The font families a document names (its body, styles and theme), to load only those. */
function usedFamilies(bytes: Uint8Array): Set<string> {
	const found = new Set<string>(["Calibri"]);
	try {
		const parts = unzipSync(bytes, {
			filter: (f) =>
				/^word\/(document|styles|numbering)\.xml$|^word\/theme\/theme\d+\.xml$/.test(f.name),
		});
		for (const data of Object.values(parts)) {
			const xml = strFromU8(data);
			for (const m of xml.matchAll(/(?:w:ascii|w:hAnsi|w:cs|typeface)="([^"]+)"/g)) found.add(m[1]);
		}
	} catch {
		// Not a package the editor can read either: it reports that itself.
	}
	return found;
}

function fontSources(fontBase: string, bytes: Uint8Array) {
	const used = usedFamilies(bytes);
	return Object.entries(FAMILY_FILES)
		.filter(([family]) => used.has(family))
		.flatMap(([family, file]) =>
			STYLES.map((s) => ({
				url: `${fontBase}/${file}-${s}.ttf`,
				family,
				weight: STYLE_OF[s].weight,
				style: STYLE_OF[s].style,
			}))
		);
}

export async function mountDocxEditor(
	el: HTMLElement,
	options: MountOptions
): Promise<DocxEditorHandle> {
	const i18n =
		options.locale === "it" ? (await import("@docx-editor.dev/i18n/it")).default : undefined;
	const fonts = customFonts({ sources: fontSources(options.fontBase, options.bytes) });
	let ref: DocxEditorRef | null = null;
	const root = createRoot(el);
	root.render(
		createElement(DocxEditor, {
			ref: (r: DocxEditorRef | null) => {
				ref = r;
			},
			// A copy: the editor may take ownership of the buffer, and this tab keeps the original to reopen.
			document: options.bytes.slice(),
			fonts,
			title: options.title,
			// Fit the page to the pane (down to 30%, never above 100%): a phone shows the whole width.
			zoomMode: { type: "fit", fit: "pageWidth", minZoom: 0.3, maxZoom: 1 },
			fontNotice: false,
			// The editor says why it cannot open a file itself; the host shows the ordinary preview instead,
			// so the dialog's text is only a placeholder and this callback is the signal.
			openFailure: {
				message: (failure: { reason?: unknown }) => {
					setTimeout(options.onOpenFailed, 0);
					return String(failure.reason ?? "");
				},
			},
			author: options.author,
			mode: "edit",
			colorMode: options.dark ? "dark" : "light",
			locale: options.locale === "it" ? "it-IT" : "en-US",
			i18n,
			onChange: options.onChange,
			onReady: options.onReady,
			onSave: options.onSaveRequest,
			// No file picker: the document is the one the chat holds.
			onOpen: () => undefined,
		})
	);
	return {
		async save() {
			const out = await ref?.save();
			return out ? new Uint8Array(out) : null;
		},
		destroy() {
			root.unmount();
		},
	};
}
