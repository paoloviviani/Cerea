import type { ObjectId } from "mongodb";

/**
 * The editor behind the document tools (ADR 0135). The tools (`doc_outline`, `doc_read`, `doc_edit`)
 * know nothing about any editor: they ask the registered backend whether the user has the file open
 * and can be edited live. With no backend registered, or one that is not `live`, they work on the
 * stored file exactly as they always did.
 *
 * Two shapes fit:
 *  - a **live** backend (Euro-Office with the co-editor): the assistant joins the open document;
 *    `open` answers a handle, and outline/read/apply go through it;
 *  - a **client-only** editor (a light in-browser editor, no server): `live` is false, `open` never
 *    yields a handle. It only writes the user's own saves into the working copy and snapshots
 *    (`documents/live/liveDocument.ts`: `saveFromEditor`), which the tools already read ahead of the
 *    stored version.
 * Euro-Office registers itself in `euroOffice/backend.ts`.
 */
export type LiveEditor = "word" | "cell" | "slide";

export interface LiveHandle {
	room: string;
	editor: LiveEditor;
	/** The editing session the assistant joined. */
	key: string;
	name: string;
}

export type OpenLive =
	| { ok: true; live: LiveHandle }
	/** `quiet`: no editor is open or the backend is off, nothing to say; else the model is told why. */
	| { ok: false; quiet: boolean; reason: string };

export type LiveReadResult = { ok: true; content: unknown[] } | { ok: false; error: string };

export type LiveEditOutcome =
	| { ok: true; applied: Array<{ op: string; changed: number | string }> }
	| { ok: false; error: string; applied: number };

/** What `translate` answers: the operations can all be made live (opaque to the tools), or these cannot. */
export type LiveTranslation = { ok: true } | { ok: false; unsupported: string[] };

export interface LiveEditorBackend {
	readonly name: string;
	/** The assistant can edit an open document in place (false for a client-only editor). */
	readonly live: boolean;
	/** The sentence the tools' preprompt carries about live editing; null when not available now. */
	liveDescription(): string | null;
	/** The same for the doc_edit description: which operations go live. */
	liveEditDescription(): string | null;
	open(conversationId: ObjectId, name: string): Promise<OpenLive>;
	outline(handle: LiveHandle): Promise<Record<string, unknown>>;
	read(handle: LiveHandle, targets: unknown[]): Promise<LiveReadResult>;
	translate(
		editor: LiveEditor,
		operations: unknown[],
		options: { track: boolean }
	): LiveTranslation;
	apply(
		handle: LiveHandle,
		translation: Extract<LiveTranslation, { ok: true }>
	): Promise<LiveEditOutcome>;
	/** Ask the editor to hand over what the user typed, so a read sees it. Never needed to throw. */
	sync?(
		conversationId: ObjectId,
		name: string,
		options?: { expectChanges?: boolean }
	): Promise<unknown>;
	/** Let the assistant leave the open document (its edits went to the saved copy instead). */
	stop?(handle: LiveHandle): Promise<unknown>;
}

let registered: LiveEditorBackend | null = null;

export function registerLiveEditorBackend(backend: LiveEditorBackend | null): void {
	registered = backend;
}

/** The backend, or null: the tools then use the stored file. */
export const getLiveEditorBackend = (): LiveEditorBackend | null => registered;
