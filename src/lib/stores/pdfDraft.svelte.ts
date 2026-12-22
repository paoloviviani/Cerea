import type { FileArtifactVersion } from "#lib/utils/fileArtifacts.ts";
import type { PdfViewState } from "#lib/utils/pdfViewer.ts";

/**
 * What the pane keeps about a PDF being edited, outside the component that draws it: the
 * version with unsaved changes (so that a newer one, or a gap in the registry, never takes its
 * place) and where the user was when a save moves the pane to the new version. Signatures and
 * the changes themselves are never kept here or anywhere else.
 */
class PdfDraftStore {
	held = $state.raw<{ identifier: string | null; version: FileArtifactVersion } | null>(null);
	restore: { sha256: string; view: PdfViewState; notice: string } | null = null;
	/**
	 * Files (`<conversation id>/<name>`) with a version saved in another window that this one has
	 * not loaded: the pane counts one short, so no save here names a number until the page reloads.
	 */
	readonly miscounted = new Set<string>();
}

export const pdfDraft = new PdfDraftStore();
