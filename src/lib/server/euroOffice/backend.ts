import {
	registerLiveEditorBackend,
	type LiveEditorBackend,
} from "$lib/server/documents/live/backend";
import { syncOpenEditor } from "./commandService";
import { applyLive, liveOutline, liveRead, openLive, translateOperations } from "./liveTools";
import { coeditorSettings, stopParticipant } from "./participant";

/**
 * Euro-Office as the editor behind the document tools: the assistant joins the open document through
 * the co-editor service (`coeditor/`). Registered once at start (hooks.server.ts); it is quiet
 * (the tools use the stored file) while the co-editor is not configured or no editor is open.
 */
export const euroOfficeBackend: LiveEditorBackend = {
	name: "euro-office",
	live: true,
	liveDescription: () =>
		coeditorSettings()
			? "When the person has a Word, Excel or PowerPoint file open in their Office editor, doc_outline and doc_read " +
				"give the open document as it is right now (their typing included) and doc_edit changes it live, as " +
				'"Cerea assistant", directly (tracked changes only when they ask for them); the result says so. ' +
				"A call with an operation that cannot be made live is applied to the saved copy instead, and says so. "
			: null,
	liveEditDescription: () =>
		coeditorSettings()
			? "A file the person has open in the Office editor is edited live instead, in the open document " +
				"(the operations replace_text, set_paragraph_text, insert_paragraph_after, set_table_cell and " +
				"add_comment with `find` for Word; set_cells for Excel; set_placeholder_text for PowerPoint, " +
				"with a shape number as `placeholder`): one version per reply, kept for you to restore. " +
				"Anything else in the call makes the whole call apply to the saved copy, and the result says so. "
			: null,
	open: openLive,
	outline: liveOutline,
	read: liveRead,
	translate: translateOperations,
	apply: (handle, translation) => applyLive(handle, translation as Parameters<typeof applyLive>[1]),
	sync: (conversationId, name, options) =>
		syncOpenEditor(conversationId, name, options?.expectChanges ? { retryMs: 8000 } : undefined),
	stop: (handle) => stopParticipant(handle.key),
};

export const registerEuroOfficeBackend = () => registerLiveEditorBackend(euroOfficeBackend);
