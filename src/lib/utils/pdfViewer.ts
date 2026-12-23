/**
 * The PDF viewer: pdf.js's own viewer components (pages drawn as they are
 * scrolled to, a selectable text layer, search, links, the outline) set up the
 * way Cerea needs them. `PdfViewer.svelte` draws the toolbar around it; anything
 * else that needs a viewer (a later editing step) starts here.
 *
 * Nothing in the file is run: no scripting, no XFA. For reading there is no annotation
 * editor and form fields are drawn as pictures of their values (`AnnotationMode.ENABLE`);
 * with `editing`, fields are inputs and pdf.js's editors are on (`pdfEditor.ts`). Read
 * docs/dev/pdf-viewer.md before changing this: pdf.js's viewer has traps.
 */
import type { PDFViewer } from "pdfjs-dist/legacy/web/pdf_viewer.mjs";
import { parsePdfLink } from "#lib/utils/pdfLink.ts";
import {
	createPdfEditor,
	guardPdfEditorListeners,
	HIGHLIGHT_COLORS,
	managers,
	type PdfEditing,
	type PdfEditorHandle,
} from "#lib/utils/pdfEditor.ts";
import { loadPdfJs, pdfAssetsPath, type PdfDocument, type PdfJs } from "#lib/utils/pdfRender.ts";

type ViewerModule = typeof import("pdfjs-dist/legacy/web/pdf_viewer.mjs");

export type PdfOutlineItem = Awaited<ReturnType<PdfDocument["getOutline"]>>[number];

export interface PdfMatches {
	current: number;
	total: number;
	/** The search is still going through the pages. */
	pending: boolean;
}

export interface PdfViewerLabels {
	/** The accessible name of a page. */
	page: (page: number, total: number) => string;
	/** The accessible name of a note annotation's icon. */
	note: () => string;
	/** When a note was written. */
	date: (date: Date) => string;
}

export interface PdfViewerOptions {
	/** The scroll container. It must be `position: absolute`. */
	container: HTMLDivElement;
	/** The element inside it that holds the pages. */
	pages: HTMLDivElement;
	doc: PdfDocument;
	labels: PdfViewerLabels;
	/** A link to another site was activated: ask the user before opening it. */
	onExternalLink: (url: URL) => void;
	onPage: (page: number) => void;
	onMatches: (matches: PdfMatches) => void;
	/** Present when the user is editing the file. */
	editing?: PdfEditing;
}

/** Where the user is in the file, kept across a rebuild of the viewer. */
export interface PdfViewState {
	/** `page-width`, or a number as pdf.js writes it. */
	scale: string;
	top: number;
	left: number;
}

export interface PdfViewerHandle {
	doc: PdfDocument;
	editor?: PdfEditorHandle;
	viewState(): PdfViewState;
	/** Go back to `state` once the pages are laid out. */
	restore(state: PdfViewState): void;
	goToPage(page: number): void;
	zoomIn(): void;
	zoomOut(): void;
	/** The default: kept when the pane is resized, until the user zooms. */
	fitWidth(): void;
	find(query: string, options?: { again?: boolean; previous?: boolean }): void;
	endFind(): void;
	goToOutline(item: PdfOutlineItem): void;
	/** Close the note popups that are open and on screen; false when none was. */
	closePopups(): boolean;
	destroy(): void;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 5;
const FIT_WIDTH = "page-width";
/** Above this a page's canvas is drawn smaller and the visible part sharpened; iOS refuses more. */
const MAX_CANVAS_PIXELS = 2 ** 24;

let loading: Promise<{ lib: PdfJs; web: ViewerModule }> | undefined;

async function loadViewer() {
	loading ??= (async () => {
		const lib = await loadPdfJs();
		// The viewer module reads the library from this global as it is evaluated.
		(globalThis as { pdfjsLib?: PdfJs }).pdfjsLib = lib;
		const [web] = await Promise.all([
			import("pdfjs-dist/legacy/web/pdf_viewer.mjs"),
			// Scoped under `.cerea-pdf` by `scopePdfViewerCss` in vite.config.ts.
			import("pdfjs-dist/legacy/web/pdf_viewer.css"),
		]);
		return { lib, web };
	})();
	loading.catch(() => (loading = undefined));
	return loading;
}

/**
 * pdf.js translates its few strings through this; its own translator only speaks
 * English, so the ones a user can meet come from Cerea's messages.
 */
function localizer(labels: PdfViewerLabels, total: number, editing?: PdfEditing) {
	const apply = (element: Element): void => {
		const own = element.matches("[data-l10n-id]") ? [element] : [];
		for (const node of [...own, ...element.querySelectorAll("[data-l10n-id]")]) {
			const id = node.getAttribute("data-l10n-id");
			const args = JSON.parse(node.getAttribute("data-l10n-args") ?? "{}") as {
				page?: number;
				dateObj?: number;
			};
			const text = id ? editing?.label(id, args) : undefined;
			if (id && text !== undefined) {
				if (id === "pdfjs-free-text2") node.setAttribute("default-content", text);
				else if (id.endsWith("-label") || id.endsWith("-alert")) {
					if (node.textContent !== text) node.textContent = text;
				} else {
					node.setAttribute("aria-label", text);
					if (node instanceof HTMLButtonElement) node.title = text;
				}
				continue;
			}
			if (id === "pdfjs-page-landmark" && args.page) {
				node.setAttribute("aria-label", labels.page(args.page, total));
				node.setAttribute("data-testid", "pdf-page");
			} else if (id === "pdfjs-text-annotation-type") {
				node.setAttribute("alt", labels.note());
			} else if (id === "pdfjs-annotation-date-time-string" && args.dateObj !== undefined) {
				node.textContent = labels.date(new Date(args.dateObj));
			}
		}
	};
	return {
		apply,
		l10n: {
			getLanguage: () => document.documentElement.lang || "en",
			getDirection: () => "ltr" as const,
			get: async (ids: string) => ids,
			translate: async (element: Element) => apply(element),
			translateOnce: async (element: Element) => apply(element),
			destroy: async () => {},
			pause: () => {},
			resume: () => {},
		},
	};
}

/**
 * Give the pages of `doc` to one viewer, until it is closed. pdf.js asks for every page of the file
 * once the first is drawn and never takes that back: a page that arrives after the viewer was
 * closed would be put in a list that is gone, and one refused because the document was closed too
 * would be logged as an error. Such a request is left without an answer instead.
 */
function pagesUntilClosed(doc: PdfDocument, closed: AbortSignal): void {
	const read = doc.getPage;
	doc.getPage = (number) =>
		new Promise((resolve, reject) => {
			read.call(doc, number).then(
				(page) => closed.aborted || resolve(page),
				(error: unknown) => closed.aborted || reject(error)
			);
		});
	// The next viewer on the same document (reading, then editing) starts from the original.
	closed.addEventListener("abort", () => (doc.getPage = read), { once: true });
}

export async function createPdfViewer(
	options: PdfViewerOptions,
	signal: AbortSignal
): Promise<PdfViewerHandle> {
	const { lib, web } = await loadViewer();
	signal.throwIfAborted();
	const { container, pages, doc, labels, onExternalLink, onPage, onMatches } = options;
	// A file whose first page cannot be read would otherwise open as an empty pane.
	await doc.getPage(1);
	signal.throwIfAborted();
	const events = new AbortController();
	const { apply, l10n } = localizer(labels, doc.numPages, options.editing);

	const eventBus = new web.EventBus();
	// A link or a contents entry never sets the zoom: it would switch off fit to width.
	const linkService = new web.PDFLinkService({ eventBus, ignoreDestinationZoom: true });
	// Links of a PDF never carry a real `href`: a click, a middle click or "open in
	// new tab" would go there without the user seeing the address.
	linkService.addLinkAttributes = (link: HTMLAnchorElement, url: string) => {
		const safe = parsePdfLink(url);
		link.removeAttribute("href");
		link.onclick = () => {
			if (safe) onExternalLink(safe);
			return false;
		};
		if (!safe) return;
		link.title = safe.href;
		link.setAttribute("role", "link");
		link.tabIndex = 0;
		link.onkeydown = (event) => {
			if (event.key !== "Enter") return;
			event.preventDefault();
			onExternalLink(safe);
		};
	};
	// Internal links are handled by their own click handler; this is only what a
	// middle click would open.
	linkService.getAnchorUrl = () => "#";
	// The file's embedded files are never handed to the page. pdf.js's play button for a
	// RichMedia, Screen or Sound annotation would load one with the type the file names: a
	// playlist (`audio/mpegurl`) makes the browser fetch any address, with the user's cookies.
	linkService.getAttachmentContent = async () => null;
	const findController = new web.PDFFindController({ eventBus, linkService });
	const editing = options.editing;
	// The editor is made first, since the viewer takes its dialog managers; it reaches the viewer
	// only later, when a tool is picked.
	let editor: PdfEditorHandle | undefined;
	if (editing) {
		guardPdfEditorListeners(lib);
		editor = createPdfEditor({
			lib,
			viewer: {
				get currentPageNumber() {
					return viewer.currentPageNumber;
				},
				get annotationEditorMode() {
					return viewer.annotationEditorMode;
				},
				set annotationEditorMode(mode) {
					viewer.annotationEditorMode = mode;
				},
			} as PDFViewer,
			eventBus,
			doc,
			container,
			pages,
			editing,
			signal: events.signal,
		});
	}
	const viewerOptions = {
		container,
		viewer: pages,
		eventBus,
		linkService,
		findController,
		l10n: l10n as unknown as ConstructorParameters<ViewerModule["PDFViewer"]>[0]["l10n"],
		annotationMode: editing ? lib.AnnotationMode.ENABLE_FORMS : lib.AnnotationMode.ENABLE,
		annotationEditorMode: editing
			? lib.AnnotationEditorType.NONE
			: lib.AnnotationEditorType.DISABLE,
		...(editing
			? {
					...managers.get(editing),
					annotationEditorHighlightColors: HIGHLIGHT_COLORS.map(
						(color) => `${color.name}=${color.value}`
					).join(","),
					viewerAlert: editing.alert,
				}
			: {}),
		// pdf.js makes a note's icon address from this, "annotation-", the name the file gives
		// the note and ".svg". The `#` leaves all of that in the fragment, which is never sent:
		// a name such as `../../api/x` would otherwise be a request with the user's cookies.
		imageResourcesPath: `${pdfAssetsPath(lib)}images/annotation-note.svg#`,
		maxCanvasPixels: MAX_CANVAS_PIXELS,
		// Not in the published types: it disconnects the viewer's observer and scroll listener.
		abortSignal: events.signal,
	};
	const viewer: PDFViewer = new web.PDFViewer(viewerOptions);
	linkService.setViewer(viewer);

	const fitWidth = () => {
		if (container.clientWidth > 0) viewer.currentScaleValue = FIT_WIDTH;
	};
	const fitting = () => !viewer.currentScaleValue || viewer.currentScaleValue === FIT_WIDTH;
	// The place to go back to waits for every page of the file, which can take a while: a user
	// who has moved in the meantime stays where they went.
	let restoring: PdfViewState | undefined;
	/** Where the last zoom left the page area: elsewhere since, something else scrolled it. */
	let rested: { top: number; left: number } | undefined;
	const rest = () => (rested = { top: container.scrollTop, left: container.scrollLeft });
	const pending = () =>
		!rested || (rested.top === container.scrollTop && rested.left === container.scrollLeft)
			? restoring
			: undefined;
	const moved = () => (restoring = undefined);
	const listening = { capture: true, passive: true, signal: events.signal };
	container.addEventListener("wheel", moved, listening);
	container.addEventListener("pointerdown", moved, listening);
	// A key that scrolls shows in the position; one typed into a field may not scroll at all.
	container.addEventListener(
		"keydown",
		({ target }) => {
			const field = target as HTMLElement;
			if (field.isContentEditable || field.matches("input, textarea, select")) moved();
		},
		listening
	);
	/** The zoom needs no other page, so it does not wait. */
	function rescale(): void {
		const scale = restoring?.scale;
		if (scale && scale !== FIT_WIDTH) viewer.currentScaleValue = scale;
		else fitWidth();
		rest();
	}
	function applyRestore(): void {
		if (!restoring || !viewer.pagesCount) return;
		// Read in the frame itself: the user may move before it, and a busy machine draws it late.
		requestAnimationFrame(() => {
			const state = pending();
			restoring = undefined;
			if (!state) return;
			container.scrollTop = state.top;
			container.scrollLeft = state.left;
		});
	}

	eventBus.on("pagesinit", () => {
		// pdf.js listens for `copy` on the whole document and, when the selection spans this
		// hidden element, copies all of the PDF's text instead: select all and copy anywhere in
		// the app would do that. Out of the document it is never in a selection. Copying selected
		// PDF text is the text layer's own handler and does not need it.
		container.querySelector("#hiddenCopyElement")?.remove();
		apply(pages);
		rescale();
		// Every page has its size once they are all known: scrolling down lands where it did.
		void viewer.pagesPromise?.then(applyRestore);
	});
	eventBus.on("pagechanging", ({ pageNumber }: { pageNumber: number }) => onPage(pageNumber));
	let matches = { current: 0, total: 0 };
	eventBus.on("updatefindmatchescount", (event: { matchesCount: typeof matches }) => {
		matches = event.matchesCount;
		onMatches({ ...matches, pending: false });
	});
	eventBus.on(
		"updatefindcontrolstate",
		(event: { state: number; matchesCount: typeof matches }) => {
			matches = event.matchesCount;
			onMatches({ ...matches, pending: event.state === web.FindState.PENDING });
		}
	);

	// Notes' popups are built when first shown, after the page was translated.
	const added = new MutationObserver((records) => {
		for (const record of records) {
			for (const node of record.addedNodes) if (node instanceof Element) apply(node);
		}
	});
	added.observe(pages, { childList: true, subtree: true });
	// The editor changes an element's id after it is in the page; pdf.js's own translator
	// watches for that too.
	const relabelled = editing
		? new MutationObserver((records) => {
				for (const record of records) apply(record.target as Element);
			})
		: undefined;
	relabelled?.observe(pages, {
		subtree: true,
		attributeFilter: ["data-l10n-id", "data-l10n-args"],
	});
	if (editing) {
		const alerts = new MutationObserver(() => apply(editing.alert));
		alerts.observe(editing.alert, {
			attributeFilter: ["data-l10n-id", "data-l10n-args"],
		});
		events.signal.addEventListener("abort", () => alerts.disconnect());
	}

	// pdf.js does not follow its container's size by itself. A change of height only brings
	// pages into view; only a change of width changes the fit.
	let refit: ReturnType<typeof setTimeout> | undefined;
	let width = container.clientWidth;
	const resized = new ResizeObserver(() => {
		clearTimeout(refit);
		refit = setTimeout(() => {
			if (container.clientWidth !== width) {
				width = container.clientWidth;
				if (viewer.pagesCount && fitting()) {
					// The refit scrolls too, which is not the user moving.
					restoring = pending();
					fitWidth();
					rest();
				}
			}
			viewer.update();
		}, 100);
	});
	resized.observe(container);

	pagesUntilClosed(doc, events.signal);
	viewer.setDocument(doc);
	linkService.setDocument(doc);

	const zoom = (steps: number) => {
		if (!viewer.pagesCount) return;
		moved();
		const scale = viewer.currentScale * 1.2 ** steps;
		viewer.currentScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
	};

	return {
		doc,
		editor,
		// Rebuilt again before the last place was reached: that place is still the user's.
		viewState: () =>
			pending() ?? {
				scale: viewer.currentScaleValue ?? FIT_WIDTH,
				top: container.scrollTop,
				left: container.scrollLeft,
			},
		restore(state) {
			restoring = state;
			rested = undefined;
			if (!viewer.pagesCount) return;
			rescale();
			void viewer.pagesPromise?.then(applyRestore);
		},
		goToPage(page) {
			if (!viewer.pagesCount) return;
			moved();
			viewer.currentPageNumber = Math.min(doc.numPages, Math.max(1, page));
		},
		zoomIn: () => zoom(1),
		zoomOut: () => zoom(-1),
		fitWidth() {
			moved();
			fitWidth();
		},
		find(query, { again = false, previous = false } = {}) {
			moved();
			eventBus.dispatch("find", {
				source: null,
				type: again ? "again" : "",
				query,
				caseSensitive: false,
				entireWord: false,
				highlightAll: true,
				findPrevious: previous,
				matchDiacritics: false,
			});
		},
		endFind() {
			eventBus.dispatch("findbarclose", { source: null });
		},
		goToOutline(item) {
			moved();
			if (item.url) {
				const safe = parsePdfLink(item.url);
				if (safe) onExternalLink(safe);
			} else if (item.dest) {
				void linkService.goToDestination(item.dest);
			}
		},
		closePopups() {
			// Pages next to the view are drawn too, with any popup the file says is open:
			// closing one the user cannot see would swallow their Escape.
			const view = container.getBoundingClientRect();
			const open = [
				...pages.querySelectorAll<HTMLElement>(".popupAnnotation:not([hidden])"),
			].filter((popup) => {
				const box = popup.getBoundingClientRect();
				return (
					box.bottom > view.top &&
					box.top < view.bottom &&
					box.right > view.left &&
					box.left < view.right
				);
			});
			for (const popup of open) {
				// A click is pdf.js's way to unpin a popup; one shown by hovering has no listener.
				popup.click();
				popup.hidden = true;
			}
			return open.length > 0;
		},
		destroy() {
			// The next viewer has the same page area: a frame still to come must not scroll it.
			moved();
			clearTimeout(refit);
			resized.disconnect();
			added.disconnect();
			relabelled?.disconnect();
			findController.setDocument(null as unknown as PdfDocument);
			viewer.setDocument(null as unknown as PdfDocument);
			linkService.setDocument(null);
			events.abort();
		},
	};
}
