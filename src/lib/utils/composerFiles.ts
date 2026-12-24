/**
 * The composer's attachment machinery, shared by chat and any agent surface
 * (plan milestone M2a): what a paste turns into, and — for a surface that
 * stores its files before sending rather than inside the send — the upload.
 *
 * Picking is `ChatInput`'s own (`mimeTypes` + a bindable `files`), dropping
 * is `FileDropzone` plus `FileDrag`, and the chips are `ComposerFileChips`;
 * this module is the part with no markup. Nothing here knows about a
 * conversation, an endpoint or an agent transport: the caller supplies its
 * MIME allowlist and, to upload, its endpoint.
 */

import { fileMatchesAllowlist } from "#lib/utils/mimeMatch.ts";

/**
 * Pasted text at least this long becomes an attachment chip rather than
 * composer text, unless the person turned `directPaste` on.
 */
export const LONG_PASTE_CHARS = 3984;

/** Chat's type for a long paste turned into a chip (plain text). */
export const CLIPBOARD_MIME = "application/vnd.chatui.clipboard";

export interface PastedAttachments {
	/** Files to append to the composer's, in order. */
	files: File[];
	/** The paste produced attachments, so the browser must not also paste it. */
	preventDefault: boolean;
	/** The paste was long text turned into a chip — the composer's cue to flash. */
	longText: boolean;
}

/**
 * The chip's name: "Pasted Content", with a `.json` extension when the text
 * starts like JSON (its first non-space character), which the sandbox file
 * takes its extension from.
 */
function pastedFileName(text: string): string {
	const first = text.trimStart()[0];
	return first === "{" || first === "[" ? "Pasted Content.json" : "Pasted Content";
}

/**
 * What one paste adds to the composer: a long text paste becomes a
 * clipboard chip, and pasted files are kept when the allowlist admits them
 * (wildcards included) and silently dropped otherwise.
 */
export function pastedAttachments(
	clipboard: DataTransfer | null,
	options: { mimeTypes: readonly string[]; directPaste?: boolean }
): PastedAttachments {
	const result: PastedAttachments = { files: [], preventDefault: false, longText: false };
	const textContent = clipboard?.getData("text");

	if (!options.directPaste && textContent && textContent.length >= LONG_PASTE_CHARS) {
		result.preventDefault = true;
		result.longText = true;
		result.files.push(
			new File([textContent], pastedFileName(textContent), { type: CLIPBOARD_MIME })
		);
	}

	if (!clipboard) return result;

	const pastedFiles = Array.from(clipboard.files);
	if (pastedFiles.length !== 0) {
		result.preventDefault = true;
		result.files.push(
			...pastedFiles.filter((file) => fileMatchesAllowlist(file, options.mimeTypes))
		);
	}
	return result;
}
