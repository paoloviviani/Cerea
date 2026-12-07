import { fileExtensionOf } from "$lib/utils/filePreview";

/**
 * Which viewer a Word, Excel or PowerPoint file gets in the side pane. The one place that decides:
 * a viewer is added here, never in the component that shows it.
 *
 * - `editor`: the connected Office editor (a Euro-Office server): the deployment has one, the file
 *   is in the user's own chat and its bytes are stored. The newest version opens for editing, an
 *   older one read-only (`editable` says which).
 * - `preview`: the ordinary preview. Always the fallback: nothing configured, a shared link, a
 *   read-only view, a file that is not stored, or an editor that could not open this version.
 */
export type OfficeViewer = "editor" | "preview";

export const EDITOR_EXTENSIONS = ["docx", "xlsx", "pptx"];

export interface ViewerInput {
	name: string;
	/** The deployment has an Office editor server connected. */
	editorEnabled: boolean;
	/** The user's own chat, signed in or not (never a shared link or another user's read-only view). */
	ownFile: boolean;
	/** The file's bytes are stored and can be fetched. */
	stored: boolean;
	/** The editor could not open this version (it is down, or did not become ready). */
	editorFailed: boolean;
	/** `?viewer=preview` on the page URL: the preview on purpose, to compare. */
	forced?: string | null;
}

export function chooseOfficeViewer(input: ViewerInput): OfficeViewer {
	if (
		input.editorEnabled &&
		input.ownFile &&
		input.stored &&
		!input.editorFailed &&
		input.forced !== "preview" &&
		EDITOR_EXTENSIONS.includes(fileExtensionOf(input.name))
	) {
		return "editor";
	}
	return "preview";
}

/** The editor type: the phone's reflowed editor on a narrow screen, the page layout otherwise. */
export function editorTypeFor(narrow: boolean): "mobile" | "desktop" {
	return narrow ? "mobile" : "desktop";
}
