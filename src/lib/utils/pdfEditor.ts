/**
 * pdf.js's annotation editors (highlight, text, drawing, image, signature, comment, form
 * fields) set up for Cerea. `pdfViewer.ts` creates the viewer with editing on; this is what
 * talks to its `AnnotationEditorUIManager`. Read docs/dev/pdf-viewer.md first: pdf.js's editor
 * listens on the whole window and document, and the guard below is what keeps it out of the
 * rest of the app.
 */
import type { PDFViewer } from "pdfjs-dist/legacy/web/pdf_viewer.mjs";
import type { PdfDocument, PdfJs } from "#lib/utils/pdfRender.ts";

export type PdfTool = "select" | "highlight" | "text" | "draw" | "image" | "signature";

/** What the editing toolbar chooses, per tool. */
export interface PdfToolSettings {
	highlightColor: string;
	textColor: string;
	textSize: number;
	drawColor: string;
	drawThickness: number;
}

export const HIGHLIGHT_COLORS = [
	{ name: "yellow", value: "#FFFF98" },
	{ name: "green", value: "#53FFBC" },
	{ name: "blue", value: "#80EBFF" },
	{ name: "pink", value: "#FFCBE6" },
	{ name: "red", value: "#FF4F5F" },
] as const;

export const INK_COLORS = [
	{ name: "black", value: "#000000" },
	{ name: "blue", value: "#1c4fd8" },
	{ name: "red", value: "#d11a1a" },
	{ name: "green", value: "#0f7a3d" },
] as const;

export const TEXT_SIZES = [10, 12, 16, 24] as const;
export const DRAW_THICKNESSES = [1, 3, 6, 12] as const;

export const DEFAULT_TOOL_SETTINGS: PdfToolSettings = {
	highlightColor: HIGHLIGHT_COLORS[0].value,
	textColor: INK_COLORS[0].value,
	textSize: 12,
	drawColor: INK_COLORS[0].value,
	drawThickness: 3,
};

export interface PdfEditState {
	tool: PdfTool;
	/** There are changes that no save has taken. */
	dirty: boolean;
	canUndo: boolean;
	canRedo: boolean;
	hasSelected: boolean;
}

/** A signature as the dialog hands it over; pdf.js turns it into the picture. */
export type SignatureInput =
	| { kind: "draw"; strokes: number[][]; width: number; height: number; thickness: number }
	| { kind: "text"; text: string }
	| { kind: "image"; bitmap: ImageBitmap };

export interface AltTextValue {
	altText: string;
	decorative: boolean;
}

/** A comment the user opened: its text and what can be done with it. */
export interface CommentView {
	text: string;
	edit: () => void;
	remove: () => void;
}

export interface PdfDialogs {
	/** Null when the user cancels. */
	comment: (current: string) => Promise<string | null>;
	signature: () => Promise<SignatureInput | null>;
	altText: (current: AltTextValue) => Promise<AltTextValue | null>;
	showComment: (view: CommentView | null) => void;
}

export interface PdfEditing {
	dialogs: PdfDialogs;
	/** Names the signature for screen readers. */
	signatureDescription: string;
	/** Where pdf.js announces what it added. A live region, out of view. */
	alert: HTMLDivElement;
	/** The element the comment buttons say they open. */
	commentAnchor: HTMLElement;
	/** The text of one `data-l10n-id` the editor uses. */
	label: (id: string, args: Record<string, unknown>) => string | undefined;
	onState: (state: PdfEditState) => void;
}

/** pdf.js's `AnnotationEditorUIManager`, the parts used here. */
interface Editor {
	comment?: string | { text?: string | null } | null;
	altTextData?: Partial<AltTextValue> | null;
	div?: HTMLElement;
	pageDimensions: [number, number];
	editComment: () => void;
	remove: () => void;
	addSignature: (data: unknown, height: number, description: string, uuid: null) => void;
	getDrawnSignature: (lines: unknown) => unknown;
	getFromText: (text: string, font: Record<string, string>) => unknown;
	getFromImage: (bitmap: ImageBitmap) => unknown;
}

interface UIManager {
	cereaAllows?: (name: GuardedName, event: Event) => boolean;
	undo: () => void;
	redo: () => void;
	delete: () => void;
	endCurrentEditing: () => void;
	commentSelection: (from: string) => void;
	highlightSelection: (from: string) => void;
	readonly hasSelection: boolean;
	readonly firstSelectedEditor: Editor;
}

type GuardedName = "keydown" | "copy" | "cut" | "paste" | "dragOver" | "drop";
const GUARDED: GuardedName[] = ["keydown", "copy", "cut", "paste", "dragOver", "drop"];

/**
 * pdf.js adds `keydown` to the window and `copy`, `cut`, `paste`, `dragover` and `drop` to the
 * document, and its handlers cancel the event whatever its target: Ctrl+Z, Delete or a paste in
 * the chat's message box would go to the PDF. Each handler first asks the manager's
 * `cereaAllows`. Patched on the prototype because the drag and key listeners are bound inside
 * the constructor, before any instance can be reached.
 */
export function guardPdfEditorListeners(lib: PdfJs): void {
	const proto = (lib as unknown as { AnnotationEditorUIManager: { prototype: object } })
		.AnnotationEditorUIManager.prototype as Record<string, unknown> & { cereaGuarded?: boolean };
	if (proto.cereaGuarded) return;
	proto.cereaGuarded = true;
	for (const name of GUARDED) {
		const original = proto[name] as (this: UIManager, event: Event) => unknown;
		proto[name] = function (this: UIManager, event: Event) {
			if (this.cereaAllows && !this.cereaAllows(name, event)) return undefined;
			return original.call(this, event);
		};
	}
}

/** A clipboard that would make pdf.js fetch an address (a pasted image's `bitmapUrl`). */
export function unsafeEditorClipboard(data: string): boolean {
	if (!data) return false;
	let parsed: unknown;
	try {
		parsed = JSON.parse(data);
	} catch {
		return true;
	}
	const unsafe = (value: unknown): boolean => {
		if (!value || typeof value !== "object") return false;
		return Object.entries(value).some(([key, entry]) =>
			key === "bitmapUrl"
				? entry !== null && entry !== undefined && !String(entry).startsWith("data:image/")
				: unsafe(entry)
		);
	};
	return unsafe(parsed);
}

function isFormField(target: EventTarget | null): boolean {
	return (
		target instanceof HTMLInputElement ||
		target instanceof HTMLTextAreaElement ||
		target instanceof HTMLSelectElement
	);
}

export interface PdfEditorOptions {
	lib: PdfJs;
	viewer: PDFViewer;
	eventBus: {
		on: (name: string, listener: (event: never) => void, options?: object) => void;
		dispatch: (name: string, event: object) => void;
	};
	doc: PdfDocument;
	container: HTMLDivElement;
	pages: HTMLDivElement;
	editing: PdfEditing;
	signal: AbortSignal;
}

export interface PdfEditorHandle {
	setTool: (tool: PdfTool) => Promise<void>;
	/** Ask for an image file and put it on the current page. */
	addImage: () => Promise<void>;
	addSignature: () => Promise<void>;
	/** Comment the selected text or item; false when neither is selected. */
	comment: () => boolean;
	setSettings: (settings: PdfToolSettings) => void;
	undo: () => void;
	redo: () => void;
	removeSelected: () => void;
	/** Finish what is being typed or drawn and say whether a save has something to take. */
	commit: () => boolean;
	isDirty: () => boolean;
	/** The whole file with the changes; it does not reset `dirty`, see `markSaved`. */
	bytes: () => Promise<Uint8Array>;
	markSaved: () => void;
}

export function createPdfEditor(options: PdfEditorOptions): PdfEditorHandle {
	const { lib, viewer, eventBus, doc, container, pages, editing, signal } = options;
	const { AnnotationEditorType: Type, AnnotationEditorParamsType: Param } = lib;
	const modes: Record<PdfTool, number> = {
		select: Type.NONE,
		highlight: Type.HIGHLIGHT,
		text: Type.FREETEXT,
		draw: Type.INK,
		image: Type.STAMP,
		signature: Type.SIGNATURE,
	};
	const storage = doc.annotationStorage;
	const root = container.closest<HTMLElement>(".cerea-pdf") ?? container;

	let ui: UIManager | undefined;
	let settings = DEFAULT_TOOL_SETTINGS;
	let tool: PdfTool = "select";
	let states = { canUndo: false, canRedo: false, hasSelected: false, hasText: false };
	/** Typed or drawn and not yet taken by pdf.js into the document. */
	let pending = false;
	let baseline = "";
	let lastPointerInside = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let reported = "";
	signal.addEventListener("abort", () => clearTimeout(timer));

	function hash(): string {
		try {
			return storage.serializable.hash;
		} catch {
			// An image still loading cannot be serialised yet: it is a change.
			return "?";
		}
	}
	const isDirty = () => pending || hash() !== baseline;

	function report(): void {
		if (signal.aborted) return;
		const state: PdfEditState = {
			tool,
			dirty: isDirty(),
			canUndo: states.canUndo,
			canRedo: states.canRedo,
			hasSelected: states.hasSelected,
		};
		const next = JSON.stringify(state);
		if (next === reported) return;
		reported = next;
		editing.onState(state);
	}
	function later(): void {
		clearTimeout(timer);
		timer = setTimeout(report, 60);
	}

	function param(type: number, value: unknown): void {
		eventBus.dispatch("switchannotationeditorparams", { source: null, type, value });
	}
	function applySettings(): void {
		if (tool === "highlight") param(Param.HIGHLIGHT_COLOR, settings.highlightColor);
		else if (tool === "text") {
			param(Param.FREETEXT_COLOR, settings.textColor);
			param(Param.FREETEXT_SIZE, settings.textSize);
		} else if (tool === "draw") {
			param(Param.INK_COLOR, settings.drawColor);
			param(Param.INK_THICKNESS, settings.drawThickness);
		}
	}

	const inside = (node: EventTarget | null) => node instanceof Node && root.contains(node);
	/** Whether pdf.js may act on this event: only what happens in the PDF is its business. */
	function allows(name: GuardedName, event: Event): boolean {
		const target = event.target;
		if (name === "drop" || name === "dragOver") {
			return inside(target) && !(target instanceof HTMLElement && target.isContentEditable);
		}
		const onPage = target === document.body || target === document.documentElement;
		if (!inside(target) && !(onPage && lastPointerInside)) return false;
		if (isFormField(target)) return false;
		if (name === "copy" || name === "cut") {
			// Copying selected text is the browser's.
			const selection = document.getSelection();
			return !selection || selection.isCollapsed;
		}
		if (name === "paste") {
			if (target instanceof HTMLElement && target.isContentEditable) return false;
			const data = (event as ClipboardEvent).clipboardData?.getData("application/pdfjs") ?? "";
			if (unsafeEditorClipboard(data)) {
				event.preventDefault();
				return false;
			}
		}
		if (name === "keydown") {
			// With nothing to drop, Escape is the side pane's.
			const key = (event as KeyboardEvent).key;
			if (key === "Escape" && !ui?.hasSelection && !states.hasSelected) return false;
		}
		return true;
	}

	const on = <T>(name: string, listener: (event: T) => void) =>
		eventBus.on(name, listener as (event: never) => void, { signal });

	on<{ uiManager: UIManager }>("annotationeditoruimanager", ({ uiManager }) => {
		ui = uiManager;
		uiManager.cereaAllows = allows;
		baseline = hash();
	});
	on<{ details: Record<string, boolean> }>("editingstateschanged", ({ details }) => {
		states = {
			canUndo: details.hasSomethingToUndo ?? states.canUndo,
			canRedo: details.hasSomethingToRedo ?? states.canRedo,
			hasSelected: details.hasSelectedEditor ?? states.hasSelected,
			hasText: details.hasSelectedText ?? states.hasText,
		};
		later();
	});
	on<{ mode: number }>("annotationeditormodechanged", ({ mode }) => {
		tool = (Object.keys(modes) as PdfTool[]).find((name) => modes[name] === mode) ?? "select";
		applySettings();
		later();
	});
	// pdf.js asks for another mode: a click on an item of another kind, or a comment.
	for (const name of ["switchannotationeditormode", "showannotationeditorui"]) {
		on<{ mode: number; editId?: string; mustEnterInEditMode?: boolean; editComment?: boolean }>(
			name,
			({ mode, editId, mustEnterInEditMode, editComment }) => {
				viewer.annotationEditorMode = { mode, editId, mustEnterInEditMode, editComment };
			}
		);
	}
	// Typed as `null` only in pdf.js's declarations.
	Object.assign(storage, { onSetModified: later, onResetModified: later });

	window.addEventListener(
		"pointerdown",
		(event) => {
			lastPointerInside = inside(event.target);
		},
		{ capture: true, signal }
	);
	root.addEventListener(
		"pointerdown",
		(event) => {
			// Drawing does not take the focus by itself: without this, Ctrl+Z after a stroke
			// would still go to the message box.
			if (!inside(document.activeElement) && !isFormField(event.target)) {
				container.focus({ preventScroll: true });
			}
			const target = event.target as Element;
			if (tool === "draw" && target.closest(".annotationEditorLayer")) {
				pending = true;
				later();
			}
		},
		{ capture: true, signal }
	);
	pages.addEventListener(
		"input",
		(event) => {
			if ((event.target as Element).closest(".freeTextEditor")) pending = true;
			later();
		},
		{ signal }
	);
	for (const name of ["change", "pointerup", "keyup", "focusout", "click"]) {
		pages.addEventListener(name, later, { signal });
	}
	// Dragged HTML would be inserted as it is in a text box, images and all.
	root.addEventListener(
		"drop",
		(event) => {
			if (event.target instanceof HTMLElement && event.target.isContentEditable) {
				event.preventDefault();
			}
		},
		{ capture: true, signal }
	);

	function modeReady(wanted: number): Promise<void> {
		return new Promise((resolve) => {
			const done = new AbortController();
			eventBus.on(
				"annotationeditormodechanged",
				(({ mode }: { mode: number }) => {
					if (mode !== wanted) return;
					done.abort();
					resolve();
				}) as (event: never) => void,
				{ signal: AbortSignal.any([signal, done.signal]) }
			);
		});
	}

	async function setTool(next: PdfTool): Promise<void> {
		if (!ui) return;
		const hadText = states.hasText;
		const mode = modes[next];
		// Read as a number, written as an object: the published types say otherwise.
		if ((viewer.annotationEditorMode as unknown as number) !== mode) {
			// A note still being typed in is left first. The toolbar's buttons do not take the
			// focus, and pdf.js, finishing that note during the switch, would focus it again and
			// switch straight back to the note's own tool.
			const active = document.activeElement;
			if (active?.closest(".annotationEditorLayer") && container.contains(active)) {
				container.focus({ preventScroll: true });
			}
			const ready = modeReady(mode);
			viewer.annotationEditorMode = { mode };
			await ready;
		}
		// Text already selected when the highlighter is picked up is highlighted.
		if (next === "highlight" && hadText) ui.highlightSelection("toolbar");
	}

	/** The comment manager pdf.js expects the application to have. */
	const commentText = (target: Editor) =>
		typeof target.comment === "string" ? target.comment : (target.comment?.text ?? "");
	let shown: Editor | null = null;
	function hideComment(): void {
		shown = null;
		editing.dialogs.showComment(null);
	}
	const commentManager = {
		dialogElement: editing.commentAnchor,
		setSidebarUiManager() {},
		showSidebar() {},
		hideSidebar() {},
		destroyPopup: hideComment,
		destroy: hideComment,
		updateComment: () => later(),
		updatePopupColor() {},
		removeComments: () => {
			hideComment();
			later();
		},
		makeCommentColor(color: string | ArrayLike<number>): string {
			return typeof color === "string" ? color : `rgb(${color[0]}, ${color[1]}, ${color[2]})`;
		},
		showDialog(_ui: unknown, target: Editor) {
			hideComment();
			void editing.dialogs.comment(commentText(target)).then((text) => {
				if (text === null || signal.aborted) return;
				target.comment = text.trim();
				later();
			});
		},
		toggleCommentPopup(target: Editor | null, selected: boolean, visibility?: boolean) {
			// Hovering does nothing: a comment opens when its button is pressed.
			if (visibility !== undefined) return;
			if (!target || !selected) {
				if (!target || shown === target) hideComment();
				return;
			}
			shown = target;
			editing.dialogs.showComment({
				text: commentText(target),
				edit: () => {
					hideComment();
					target.editComment();
				},
				remove: () => {
					hideComment();
					target.comment = "";
					later();
				},
			});
		},
	};

	const signatureManager = {
		loadSignatures: async () => {},
		destroy() {},
		renderEditButton: async () => {
			const none = document.createElement("span");
			none.hidden = true;
			return none;
		},
		async getSignature({ editor }: { editor: Editor }) {
			const input = await editing.dialogs.signature();
			if (signal.aborted) return;
			let data: unknown;
			if (input?.kind === "draw") {
				data = editor.getDrawnSignature({
					curves: input.strokes.map((points) => ({ points })),
					thickness: input.thickness,
					width: input.width,
					height: input.height,
				});
			} else if (input?.kind === "text") {
				data = editor.getFromText(input.text, {
					fontFamily: "cursive",
					fontStyle: "italic",
					fontWeight: "400",
				});
			} else if (input?.kind === "image") {
				data = editor.getFromImage(input.bitmap);
			}
			if (!data) {
				editor.remove();
			} else {
				// Nothing is kept: no identifier, so pdf.js cannot store it either.
				const height = Math.min(60, editor.pageDimensions[1] / 8);
				editor.addSignature(data, height, editing.signatureDescription, null);
			}
			later();
		},
	};

	const altTextManager = {
		destroy() {},
		async editAltText(_ui: unknown, editor: Editor) {
			const value = await editing.dialogs.altText({
				altText: editor.altTextData?.altText ?? "",
				decorative: editor.altTextData?.decorative ?? false,
			});
			if (value && !signal.aborted) editor.altTextData = value;
			later();
		},
	};

	// Read by the viewer as it is constructed.
	managers.set(editing, { commentManager, signatureManager, altTextManager });

	return {
		setTool,
		async addImage() {
			await setTool("image");
			param(Param.CREATE, {});
			later();
		},
		async addSignature() {
			await setTool("signature");
			param(Param.CREATE, {});
		},
		comment() {
			if (!ui) return false;
			if (states.hasText && !document.getSelection()?.isCollapsed) {
				ui.commentSelection("toolbar");
				return true;
			}
			if (ui.hasSelection) {
				ui.firstSelectedEditor.editComment();
				return true;
			}
			return false;
		},
		setSettings(next) {
			settings = next;
			applySettings();
			later();
		},
		undo: () => {
			ui?.undo();
			later();
		},
		redo: () => {
			ui?.redo();
			later();
		},
		removeSelected: () => {
			ui?.delete();
			later();
		},
		commit() {
			// A field being typed in has already stored its value.
			ui?.endCurrentEditing();
			pending = false;
			report();
			return isDirty();
		},
		isDirty,
		async bytes() {
			ui?.endCurrentEditing();
			pending = false;
			return await doc.saveDocument();
		},
		markSaved() {
			pending = false;
			baseline = hash();
			report();
		},
	};
}

/** The dialog adapters `createPdfEditor` made, for the viewer's constructor. */
export const managers = new WeakMap<
	PdfEditing,
	{ commentManager: unknown; signatureManager: unknown; altTextManager: unknown }
>();
