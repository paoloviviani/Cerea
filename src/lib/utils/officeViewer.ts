import { fileExtensionOf } from "$lib/utils/filePreview";

/**
 * Which viewer a Word, Excel or PowerPoint file gets in the side pane. The one place that decides:
 * a viewer is added here, never in the component that shows it.
 *
 * - `cryptpad`: a CryptPad instance's Office editors (run in the browser, no Document Server), for the
 *   newest version of the owner's own file; the first choice when the deployment has one.
 * - `euro-office`: the connected Euro-Office Document Server's editor (needs the deployment to
 *   have one, and the owner's own chat). Older versions open in it read-only.
 * - `docx-editor`: the in-page Word editor (trial), for the newest version of a .docx.
 * - `preview`: the ordinary preview. Always the fallback, and the answer for shared links.
 */
export type OfficeViewer = "cryptpad" | "euro-office" | "docx-editor" | "preview";

export const SERVER_EDITOR_EXTENSIONS = ["docx", "xlsx", "pptx"];

export interface ViewerInput {
	name: string;
	/** The deployment has a CryptPad instance connected. */
	cryptpad?: boolean;
	/** The deployment has a Euro-Office server connected. */
	euroOffice: boolean;
	/** The owner's own chat (never a shared link or a read-only view). */
	ownFile: boolean;
	/** The owner's chat and this is the file's newest version. */
	editable: boolean;
	/** The file's bytes are stored and can be fetched. */
	stored: boolean;
	/** Small enough for the in-page editor. */
	withinInPageLimit: boolean;
	/** A viewer that could not open this version, by name. */
	failed: ReadonlySet<OfficeViewer>;
	/** `?viewer=` on the page URL, to compare viewers while this is a trial. */
	forced?: string | null;
}

export function chooseOfficeViewer(input: ViewerInput): OfficeViewer {
	const ext = fileExtensionOf(input.name);
	const allowed = (viewer: OfficeViewer) =>
		!input.failed.has(viewer) && (!input.forced || input.forced === viewer);
	if (
		input.cryptpad &&
		input.ownFile &&
		input.editable &&
		input.stored &&
		SERVER_EDITOR_EXTENSIONS.includes(ext) &&
		allowed("cryptpad")
	) {
		return "cryptpad";
	}
	if (
		input.euroOffice &&
		input.ownFile &&
		input.stored &&
		SERVER_EDITOR_EXTENSIONS.includes(ext) &&
		allowed("euro-office")
	) {
		return "euro-office";
	}
	if (
		input.editable &&
		input.stored &&
		ext === "docx" &&
		input.withinInPageLimit &&
		allowed("docx-editor")
	) {
		return "docx-editor";
	}
	return "preview";
}
