/**
 * The PDF viewer: pdf.js's own viewer components (pages drawn as they are
 * scrolled to, a selectable text layer, search, links, the outline) set up the
 * way Cerea needs them. `PdfViewer.svelte` draws the toolbar around it; anything
 * else that needs a viewer (a later editing step) starts here.
 *
 * Nothing in the file is run or changed: no scripting, no XFA, no annotation
 * editor, and form fields are drawn as pictures of their values
 * (`AnnotationMode.ENABLE`), not as inputs. Read docs/dev/pdf-viewer.md before
 * changing this: pdf.js's viewer has traps.
 */
import type { PDFViewer } from "pdfjs-dist/legacy/web/pdf_viewer.mjs";
import { parsePdfLink } from "#lib/utils/pdfLink.ts";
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
}

export interface PdfViewerHandle {
	doc: PdfDocument;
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
function localizer(labels: PdfViewerLabels, total: number) {
	const apply = (element: Element): void => {
		const own = element.matches("[data-l10n-id]") ? [element] : [];
		for (const node of [...own, ...element.querySelectorAll("[data-l10n-id]")]) {
			const id = node.getAttribute("data-l10n-id");
			const args = JSON.parse(node.getAttribute("data-l10n-args") ?? "{}") as {
				page?: number;
				dateObj?: number;
			};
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
	const { apply, l10n } = localizer(labels, doc.numPages);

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
	const viewerOptions = {
		container,
		viewer: pages,
		eventBus,
		linkService,
		findController,
		l10n: l10n as unknown as ConstructorParameters<ViewerModule["PDFViewer"]>[0]["l10n"],
		annotationMode: lib.AnnotationMode.ENABLE,
		annotationEditorMode: lib.AnnotationEditorType.DISABLE,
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

	eventBus.on("pagesinit", () => {
		// pdf.js listens for `copy` on the whole document and, when the selection spans this
		// hidden element, copies all of the PDF's text instead: select all and copy anywhere in
		// the app would do that. Out of the document it is never in a selection. Copying selected
		// PDF text is the text layer's own handler and does not need it.
		container.querySelector("#hiddenCopyElement")?.remove();
		apply(pages);
		fitWidth();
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

	// pdf.js does not follow its container's size by itself. A change of height only brings
	// pages into view; only a change of width changes the fit.
	let refit: ReturnType<typeof setTimeout> | undefined;
	let width = container.clientWidth;
	const resized = new ResizeObserver(() => {
		clearTimeout(refit);
		refit = setTimeout(() => {
			if (container.clientWidth !== width) {
				width = container.clientWidth;
				if (viewer.pagesCount && fitting()) fitWidth();
			}
			viewer.update();
		}, 100);
	});
	resized.observe(container);

	viewer.setDocument(doc);
	linkService.setDocument(doc);

	const zoom = (steps: number) => {
		if (!viewer.pagesCount) return;
		const scale = viewer.currentScale * 1.2 ** steps;
		viewer.currentScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
	};

	return {
		doc,
		goToPage(page) {
			if (!viewer.pagesCount) return;
			viewer.currentPageNumber = Math.min(doc.numPages, Math.max(1, page));
		},
		zoomIn: () => zoom(1),
		zoomOut: () => zoom(-1),
		fitWidth,
		find(query, { again = false, previous = false } = {}) {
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
			clearTimeout(refit);
			resized.disconnect();
			added.disconnect();
			findController.setDocument(null as unknown as PdfDocument);
			viewer.setDocument(null as unknown as PdfDocument);
			linkService.setDocument(null);
			events.abort();
		},
	};
}
