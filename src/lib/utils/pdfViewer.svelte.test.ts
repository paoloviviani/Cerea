/** What becomes of the pages a viewer asked for when it is closed before they arrive. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { minimalPdf } from "#lib/utils/minimalPdf.ts";
import { openPdf } from "#lib/utils/pdfRender.ts";
import { createPdfViewer } from "#lib/utils/pdfViewer.ts";

const slow = { timeout: 15_000 };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
	vi.restoreAllMocks();
	document.body.replaceChildren();
});

/** A viewer on a file of three pages, whose second and third are held until `release`. */
async function held() {
	const { doc, destroy } = await openPdf(minimalPdf(3));
	const read = doc.getPage.bind(doc);
	const asked: number[] = [];
	let release = () => {};
	const gate = new Promise<void>((resolve) => (release = resolve));
	doc.getPage = async (n) => {
		if (n > 1) {
			asked.push(n);
			await gate;
		}
		return read(n);
	};
	const view = () => {
		const container = document.createElement("div");
		container.style.cssText = "position:absolute;width:600px;height:200px;overflow:auto";
		const pages = document.createElement("div");
		pages.className = "pdfViewer";
		container.append(pages);
		document.body.append(container);
		return createPdfViewer(
			{
				container,
				pages,
				doc,
				labels: { page: (n) => `Page ${n}`, note: () => "Note", date: String },
				onExternalLink: () => {},
				onPage: () => {},
				onMatches: () => {},
			},
			new AbortController().signal
		);
	};
	const viewer = await view();
	await expect.poll(() => asked, slow).toEqual(expect.arrayContaining([2, 3]));
	return { doc, destroy, view, viewer, release };
}

describe("a viewer closed while its pages are still being read", () => {
	it.each([
		["the document is closed too", true],
		["the document stays open for another viewer", false],
	])("reports nothing when they arrive: %s", async (_, closeDocument) => {
		const errors = vi.spyOn(console, "error");
		const rejected = vi.fn((event: PromiseRejectionEvent) => event.preventDefault());
		window.addEventListener("unhandledrejection", rejected);
		const { doc, destroy, view, viewer, release } = await held();

		viewer.destroy();
		if (closeDocument) await destroy();
		release();
		await wait(300);
		window.removeEventListener("unhandledrejection", rejected);
		expect(errors).not.toHaveBeenCalled();
		expect(rejected).not.toHaveBeenCalled();

		if (closeDocument) return;
		// The document still gives its pages, to its user and to the next viewer.
		expect((await doc.getPage(3)).pageNumber).toBe(3);
		const next = await view();
		await expect
			.poll(() => document.querySelectorAll('[data-testid="pdf-page"]').length, slow)
			.toBe(3);
		next.destroy();
		await destroy();
	});
});
