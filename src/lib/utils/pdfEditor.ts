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

/** An item on a page, as `separate` needs it. */
interface Placed {
	div?: HTMLElement;
	pageIndex: number;
	annotationElementId?: string | null;
	_uiManager: { getEditors: (pageIndex: number) => Iterable<Placed> };
	translate: (x: number, y: number) => void;
	translationDone: () => void;
}

function centre(item: Placed): { x: number; y: number } | undefined {
	const box = item.div?.getBoundingClientRect();
	return box?.width ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : undefined;
}

/**
 * pdf.js puts every new picture and signature at the middle of what is on screen, so one would
 * hide another. A new one that shares its centre with an item of the page is moved a little, in
 * screen pixels; pdf.js keeps it inside the page. Part of adding it: one Undo removes it.
 */
function separate(item: Placed): void {
	// One that is in the file stays where the file has it.
	if (item.annotationElementId) return;
	const others = [...item._uiManager.getEditors(item.pageIndex)].filter((other) => other !== item);
	const taken = () => {
		const at = centre(item);
		return others.some((other) => {
			const there = centre(other);
			return at && there && Math.hypot(at.x - there.x, at.y - there.y) < 24;
		});
	};
	// Down and right; up and left where the page ends.
	for (const step of [32, -32]) {
		for (let i = 0; i < 4 && taken(); i += 1) item.translate(step, step);
	}
	item.translationDone();
}

function isEmptySignature(editor: Placed & { _drawId?: number | null }): boolean {
	return (
		(editor.constructor as { _type?: string })._type === "signature" && editor._drawId === null
	);
}

/** pdf.js's `AnnotationEditorUIManager`, the parts used here. */
interface Editor {
	parent?: { addUndoableEditor: (editor: Editor) => void } | null;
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
	/** The editor layer of the page in view, once there is one. */
	readonly currentLayer?: object;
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
	const exports = lib as unknown as {
		AnnotationEditorUIManager?: { prototype: Record<string, unknown> & { cereaGuarded?: boolean } };
		AnnotationEditorLayer?: { prototype: { addUndoableEditor?: (editor: Placed) => void } };
	};
	const proto = exports.AnnotationEditorUIManager?.prototype;
	if (proto?.cereaGuarded) return;
	// Everything is looked up before anything is patched, so that a release that moved one of
	// these fails on every call instead of leaving the listeners and the paste filter off.
	const layer = exports.AnnotationEditorLayer?.prototype;
	const add = layer?.addUndoableEditor;
	const missing = [
		...(typeof add === "function" ? [] : ["AnnotationEditorLayer.addUndoableEditor"]),
		...GUARDED.filter((name) => typeof proto?.[name] !== "function").map(
			(name) => `AnnotationEditorUIManager.${name}`
		),
	];
	if (!proto || !layer || !add || missing.length > 0) {
		throw new Error(`pdf.js has no ${missing.join(", ")}: the PDF editor cannot be set up`);
	}
	// A new picture has its place and size when it becomes undoable (a signature: see below).
	layer.addUndoableEditor = function (editor) {
		// A new signature is empty until its dialog answers: one that is cancelled must leave
		// nothing to undo. `getSignature` adds it once it has its picture.
		if (isEmptySignature(editor)) return;
		add.call(this, editor);
		if ((editor.constructor as { _type?: string })._type === "stamp") separate(editor);
	};
	for (const name of GUARDED) {
		const original = proto[name] as (this: UIManager, event: Event) => unknown;
		proto[name] = function (this: UIManager, event: Event) {
			if (this.cereaAllows && !this.cereaAllows(name, event)) return undefined;
			return original.call(this, event);
		};
	}
	proto.cereaGuarded = true;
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

/** A form field's annotation, the parts of `getAnnotations()` used here. */
interface WidgetData {
	id: string;
	fieldType?: string;
	fieldName?: string;
	fieldValue?: unknown;
	buttonValue?: string | null;
	exportValue?: string;
	checkBox?: boolean;
	radioButton?: boolean;
}

/**
 * What the file says a field holds, as pdf.js would store it. In a radio group whose export values
 * repeat, several buttons match the value: pdf.js checks the first it draws and unchecks the rest,
 * so only the first (`chosen` holds the groups that have one) is on in the file.
 */
function originalValue(field: WidgetData, chosen: Set<string>): unknown {
	if (field.checkBox) return field.exportValue === field.fieldValue;
	if (field.radioButton) {
		const group = field.fieldName ?? field.id;
		if (field.buttonValue === null || field.fieldValue !== field.buttonValue) return false;
		if (chosen.has(group)) return false;
		chosen.add(group);
		return true;
	}
	return field.fieldValue;
}

/** A field's value in one form: a lone choice, its list and "nothing" read the same. */
function fieldValue(value: unknown): string {
	const list = (Array.isArray(value) ? value : [value])
		.filter((entry) => entry !== null && entry !== undefined && entry !== "")
		.map((entry) => (typeof entry === "string" ? entry.replace(/\r\n?/g, "\n") : entry));
	return JSON.stringify(list.map(String).sort());
}

/** A storage entry of a form field, not an editor's (those say what kind they are). */
function isFieldEntry(value: object): boolean {
	return Object.keys(value).every((key) => key === "value" || key === "formattedValue");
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
	/** While a save is out: nothing that would change the document is let through. */
	lock: (locked: boolean) => void;
	/** What the document holds now that a save would take: equal strings, equal changes. */
	state: () => string;
	/** Finish what is being typed or drawn and say whether a save has something to take. */
	commit: () => boolean;
	isDirty: () => boolean;
	/** The whole file with the changes; it does not reset `dirty`, see `markSaved`. */
	bytes: () => Promise<Uint8Array>;
	/** A save took the changes `state` describes: what `state()` answered when its bytes were made. */
	markSaved: (state: string) => void;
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
	let baseline = "[]";
	let locked = false;
	let dirtyNow = false;
	let lastPointerInside = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let reported = "";
	signal.addEventListener("abort", () => clearTimeout(timer));

	/**
	 * The last tool picked: a later pick, another mode, a page the user turns to, a save or
	 * closing ends what still waits for it.
	 */
	let request = new AbortController();
	/** A mode was asked for and pdf.js has not said it is in place. It never says so of one that
	 * a later switch overtook, so nothing waits for a particular announcement. */
	let arriving = false;
	/** The mode of the last pick. */
	let wanted: number = Type.NONE;
	/** The user has pressed, typed or scrolled since the last pick. */
	let touched = false;
	const waiting: (() => void)[] = [];
	const wake = () => {
		for (const resolve of waiting.splice(0)) resolve();
	};
	/** Waits until `ready`, or answers false when `stop` comes first. */
	async function until(ready: () => boolean, stop: AbortSignal): Promise<boolean> {
		while (!stop.aborted) {
			if (ready()) return true;
			await new Promise<void>((resolve) => {
				waiting.push(resolve);
				stop.addEventListener("abort", () => resolve(), { once: true });
			});
		}
		return false;
	}
	for (const name of ["pointerdown", "keydown", "wheel"]) {
		window.addEventListener(name, () => (touched = true), {
			capture: true,
			passive: true,
			signal,
		});
	}

	/**
	 * pdf.js keeps an entry for every form field it was asked about, changed or not (drawing a
	 * preselected radio button stores `false` for each of its siblings), so an entry counts only
	 * when it differs from the file's own value. Those values are read as pages are drawn.
	 */
	const originals = new Map<string, string>();
	const chosenRadios = new Set<string>();
	const reads = new Map<number, Promise<void>>();
	let allRead = false;
	let readingAll: Promise<void> | undefined;
	function readPage(number: number): Promise<void> {
		let read = reads.get(number);
		if (!read) {
			read = (async () => {
				const page = await doc.getPage(number);
				for (const field of (await page.getAnnotations()) as WidgetData[]) {
					if (field.fieldType)
						originals.set(field.id, fieldValue(originalValue(field, chosenRadios)));
				}
			})().catch(() => undefined);
			reads.set(number, read);
		}
		return read;
	}
	/** An entry whose field is on a page never drawn: read them all, once. */
	function readAll(): void {
		readingAll ??= (async () => {
			for (let n = 1; n <= doc.numPages && !signal.aborted; n += 1) await readPage(n);
			allRead = true;
			later();
		})();
	}

	/**
	 * The changes the document holds, as one comparable string. With `strict`, a form entry whose
	 * field is not read yet counts as a change (a save must not miss it).
	 */
	function snapshot(strict = false): string {
		let serialized: ReturnType<() => typeof storage.serializable>;
		try {
			serialized = storage.serializable;
		} catch {
			// An image still loading cannot be serialised yet: it is a change.
			return "?";
		}
		const changes: [string, string][] = [];
		for (const [key, value] of (serialized.map ?? new Map()) as Map<string, object>) {
			if (isFieldEntry(value)) {
				const original = originals.get(key);
				const now = fieldValue((value as { value?: unknown }).value);
				if (original === undefined && !allRead) {
					readAll();
					if (!strict) continue;
				}
				if (original !== now) changes.push([key, now]);
			} else changes.push([key, JSON.stringify(value)]);
		}
		// Each reading of `serializable` clones every added image: the clones are ours to free.
		for (const item of (serialized.transfer ?? []) as { close?: () => void }[]) item.close?.();
		return JSON.stringify(changes.sort(([a], [b]) => (a < b ? -1 : 1)));
	}
	const isDirty = () => pending || snapshot() !== baseline;

	function report(): void {
		if (signal.aborted) return;
		// A note left empty, or typed and then left, is pdf.js's to keep or drop by now.
		if (
			pending &&
			tool !== "draw" &&
			!pages.querySelector('.freeTextEditor [contenteditable="true"]')
		) {
			pending = false;
		}
		const state: PdfEditState = {
			tool,
			dirty: isDirty(),
			canUndo: states.canUndo,
			canRedo: states.canRedo,
			hasSelected: states.hasSelected,
		};
		dirtyNow = state.dirty;
		const next = JSON.stringify(state);
		if (next === reported) return;
		reported = next;
		editing.onState(state);
	}
	function later(): void {
		clearTimeout(timer);
		// Looking again serialises the whole document: less often once it is known to have changes.
		timer = setTimeout(report, dirtyNow ? 250 : 60);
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
		if (locked) return false;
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
		baseline = snapshot();
	});
	on<{ details: Record<string, boolean> }>("editingstateschanged", ({ details }) => {
		// Every change carries all the states, so for the pen only a changed one says something:
		// the last stroke was undone (nothing is waiting) or redone (it is, though pdf.js has not
		// put it into the document yet). Elsewhere, everything undone leaves nothing waiting.
		const undo = details.hasSomethingToUndo;
		if (undo !== undefined && (tool === "draw" ? undo !== states.canUndo : !undo)) pending = undo;
		states = {
			canUndo: details.hasSomethingToUndo ?? states.canUndo,
			canRedo: details.hasSomethingToRedo ?? states.canRedo,
			hasSelected: details.hasSelectedEditor ?? states.hasSelected,
			hasText: details.hasSelectedText ?? states.hasText,
		};
		later();
	});
	on<{ mode: number }>("annotationeditormodechanged", ({ mode }) => {
		// Leaving the pen: pdf.js has put the drawing into the document.
		if (tool === "draw") pending = false;
		tool = (Object.keys(modes) as PdfTool[]).find((name) => modes[name] === mode) ?? "select";
		arriving = false;
		applySettings();
		later();
		wake();
	});
	// pdf.js asks for another mode: a click on an item of another kind, or a comment.
	for (const name of ["switchannotationeditormode", "showannotationeditorui"]) {
		on<{ mode: number; editId?: string; mustEnterInEditMode?: boolean; editComment?: boolean }>(
			name,
			({ mode, editId, mustEnterInEditMode, editComment }) => {
				if (mode !== wanted) request.abort();
				viewer.annotationEditorMode = { mode, editId, mustEnterInEditMode, editComment };
			}
		);
	}
	on<{ pageNumber: number }>("annotationlayerrendered", ({ pageNumber }) => {
		void readPage(pageNumber).then(later);
	});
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
			if (!locked && tool === "draw" && target.closest(".annotationEditorLayer")) {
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

	/** Switches to a tool; the signal ends when this is no longer what the user wants. */
	function pick(next: PdfTool): AbortSignal | undefined {
		if (!ui || locked) return undefined;
		request.abort();
		request = new AbortController();
		touched = false;
		const mode = modes[next];
		wanted = mode;
		// Read as a number, written as an object: the published types say otherwise.
		if ((viewer.annotationEditorMode as unknown as number) !== mode) {
			// A note still being typed in is left first. The toolbar's buttons do not take the
			// focus, and pdf.js, finishing that note during the switch, would focus it again and
			// switch straight back to the note's own tool.
			const active = document.activeElement;
			if (active?.closest(".annotationEditorLayer") && container.contains(active)) {
				container.focus({ preventScroll: true });
			}
			arriving = true;
			viewer.annotationEditorMode = { mode };
		}
		return AbortSignal.any([signal, request.signal]);
	}

	async function setTool(next: PdfTool): Promise<void> {
		const hadText = states.hasText;
		const stop = pick(next);
		// Text already selected when the highlighter is picked up is highlighted.
		if (stop && next === "highlight" && hadText && (await until(() => !arriving, stop))) {
			ui?.highlightSelection("toolbar");
		}
	}

	/** The pages whose editor layer has been drawn. */
	const layers = new Set<number>();
	on<{ pageNumber: number }>("annotationeditorlayerrendered", ({ pageNumber }) => {
		layers.add(pageNumber);
		wake();
	});
	on("pagechanging", () => {
		// Not what restoring the view after a save does by itself.
		if (touched) request.abort();
		wake();
	});

	/**
	 * A new picture or signature goes on the page in view, which right after Edit or a save may
	 * have no editor layer yet, or still be switching tools: pdf.js would drop the request, so it
	 * waits.
	 */
	async function create(kind: "image" | "signature"): Promise<void> {
		const stop = pick(kind);
		if (!stop) return;
		const ready = () =>
			!arriving && tool === kind && layers.has(viewer.currentPageNumber) && !!ui?.currentLayer;
		if (!(await until(ready, stop))) return;
		param(Param.CREATE, {});
		later();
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
			if (locked) return;
			void editing.dialogs.comment(commentText(target)).then((text) => {
				if (text === null || signal.aborted || locked) return;
				target.comment = text.trim();
				later();
			});
		},
		toggleCommentPopup(target: Editor | null, selected: boolean, visibility?: boolean) {
			// Hovering does nothing: a comment opens when its button is pressed.
			if (visibility !== undefined) return;
			if (locked) return;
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
			const input = locked ? null : await editing.dialogs.signature();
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
				editor.parent?.addUndoableEditor(editor);
				separate(editor as unknown as Placed);
			}
			later();
		},
	};

	const altTextManager = {
		destroy() {},
		async editAltText(_ui: unknown, editor: Editor) {
			if (locked) return;
			const value = await editing.dialogs.altText({
				altText: editor.altTextData?.altText ?? "",
				decorative: editor.altTextData?.decorative ?? false,
			});
			if (value && !signal.aborted && !locked) editor.altTextData = value;
			later();
		},
	};

	// Read by the viewer as it is constructed.
	managers.set(editing, { commentManager, signatureManager, altTextManager });

	return {
		setTool,
		addImage: () => create("image"),
		addSignature: () => create("signature"),
		comment() {
			if (!ui || locked) return false;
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
			if (locked) return;
			settings = next;
			applySettings();
			later();
		},
		undo: () => {
			if (locked) return;
			ui?.undo();
			later();
		},
		redo: () => {
			if (locked) return;
			ui?.redo();
			later();
		},
		removeSelected: () => {
			if (locked) return;
			ui?.delete();
			later();
		},
		lock(value) {
			if (value) request.abort();
			locked = value;
		},
		state: () => snapshot(true),
		commit() {
			// A field being typed in has already stored its value.
			ui?.endCurrentEditing();
			pending = false;
			report();
			return snapshot(true) !== baseline;
		},
		isDirty,
		async bytes() {
			ui?.endCurrentEditing();
			pending = false;
			return await doc.saveDocument();
		},
		markSaved(state) {
			pending = false;
			baseline = state;
			// Said again even if unchanged: the caller has forgotten what it was told.
			reported = "";
			report();
		},
	};
}

/** The dialog adapters `createPdfEditor` made, for the viewer's constructor. */
export const managers = new WeakMap<
	PdfEditing,
	{ commentManager: unknown; signatureManager: unknown; altTextManager: unknown }
>();
