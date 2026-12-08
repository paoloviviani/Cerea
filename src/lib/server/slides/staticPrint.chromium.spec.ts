/**
 * The static print page (JavaScript-free, for Gotenberg's Chromium) from a real Chromium with
 * JavaScript turned off: one page per slide (vertical stacks included), real selectable text,
 * notes only when asked. Needs a Chromium that Playwright can launch; without one the file is
 * skipped. With GOTENBERG_TEST_URL set (a Gotenberg started with --chromium-disable-javascript) the
 * same documents also go through the real converter.
 */
import { describe, it, expect, vi } from "vitest";
import { existsSync } from "node:fs";

// vitest serves stylesheets imported with ?raw as empty text, so each one is read from disk here
vi.mock("reveal.js/dist/reveal.css?raw", async () => ({
	default: (await import("node:fs")).readFileSync("node_modules/reveal.js/dist/reveal.css", "utf8"),
}));
vi.mock("reveal.js/dist/reset.css?raw", async () => ({
	default: (await import("node:fs")).readFileSync("node_modules/reveal.js/dist/reset.css", "utf8"),
}));
vi.mock("katex/dist/katex.min.css?raw", async () => ({
	default: (await import("node:fs")).readFileSync("node_modules/katex/dist/katex.min.css", "utf8"),
}));
vi.mock("$lib/utils/slides/slides.css?raw", async () => ({
	default: (await import("node:fs")).readFileSync("src/lib/utils/slides/slides.css", "utf8"),
}));
vi.mock("./slides.css?raw", async () => ({
	default: (await import("node:fs")).readFileSync("src/lib/utils/slides/slides.css", "utf8"),
}));
vi.mock("./neutral.css?raw", async () => ({
	default: (await import("node:fs")).readFileSync("src/lib/utils/slides/neutral.css", "utf8"),
}));
vi.mock("./cerea-theme.css?raw", async () => ({
	default: (await import("node:fs")).readFileSync("src/lib/utils/slides/cerea-theme.css", "utf8"),
}));

import { chromium } from "playwright";
import { buildStaticPrintDocument } from "./staticPrint";

const hasChromium = (() => {
	try {
		return existsSync(chromium.executablePath());
	} catch {
		return false;
	}
})();

async function readPdf(pdf: Buffer): Promise<{ pages: number; text: string }> {
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), useSystemFonts: true }).promise;
	let text = "";
	for (let i = 1; i <= doc.numPages; i++) {
		const content = await (await doc.getPage(i)).getTextContent();
		text += content.items.map((it) => ("str" in it ? it.str : "")).join(" ") + "\n";
	}
	return { pages: doc.numPages, text };
}

/** What Gotenberg does with the page: a Chromium without JavaScript prints it at the page's own size. */
async function printLikeGotenberg(html: string): Promise<Buffer> {
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext({ javaScriptEnabled: false });
		const page = await context.newPage();
		await page.setContent(html, { waitUntil: "load" });
		return Buffer.from(
			await page.pdf({
				printBackground: true,
				preferCSSPageSize: true,
				margin: { top: "0", right: "0", bottom: "0", left: "0" },
			})
		);
	} finally {
		await browser.close();
	}
}

async function printWithGotenberg(url: string, html: string): Promise<Buffer> {
	const form = new FormData();
	form.append("files", new Blob([html], { type: "text/html" }), "index.html");
	for (const [k, v] of Object.entries({
		skipNetworkIdleEvent: "true",
		failOnResourceLoadingFailed: "false",
		printBackground: "true",
		preferCssPageSize: "true",
		paperWidth: "13.3333",
		paperHeight: "7.5",
		marginTop: "0",
		marginBottom: "0",
		marginLeft: "0",
		marginRight: "0",
	}))
		form.append(k, v);
	const res = await fetch(`${url}/forms/chromium/convert/html`, { method: "POST", body: form });
	if (!res.ok) throw new Error(`gotenberg ${res.status}`);
	return Buffer.from(await res.arrayBuffer());
}

const HTML_DECK = [
	"<style>.reveal .slides section{padding:60px 80px}.big{font-size:80px}</style>",
	"<section data-background-color='#112233'><div class='big'>Quarterly review</div><aside class='notes'>secret note</aside></section>",
	"<section><section><h2>Stack top</h2></section><section><h2>Stack bottom</h2></section></section>",
	"<section><p class='fragment'>Last slide</p></section>",
].join("");
const MD_DECK =
	"# Quarterly review\n\nsub\n\n---\n\n## Two\n\n- one\n- two\n\nNote: secret note\n\n---\n\n## Three\n\n| A | B |\n| - | - |\n| 1 | 2 |\n";

const engines: Array<[string, (html: string) => Promise<Buffer>, boolean]> = [
	["a Chromium without JavaScript", printLikeGotenberg, hasChromium],
	[
		"Gotenberg",
		(html) => printWithGotenberg(process.env.GOTENBERG_TEST_URL ?? "", html),
		!!process.env.GOTENBERG_TEST_URL,
	],
];

for (const [name, print, enabled] of engines) {
	describe.skipIf(!enabled)(`the static print page in ${name}`, () => {
		it("makes one page per slide, vertical stacks included, with text you can select", async () => {
			const { html, slides } = await buildStaticPrintDocument({ content: HTML_DECK });
			expect(slides).toBe(4);
			const pdf = await print(html);
			expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
			const read = await readPdf(pdf);
			expect(read.pages).toBe(4);
			for (const phrase of ["Quarterly review", "Stack top", "Stack bottom", "Last slide"]) {
				expect(read.text).toContain(phrase);
			}
			// Notes are only printed when asked for
			expect(read.text).not.toContain("secret note");
		}, 90_000);

		it("lays a Markdown deck out one page per slide, table included", async () => {
			const { html } = await buildStaticPrintDocument({ content: MD_DECK });
			const read = await readPdf(await print(html));
			expect(read.pages).toBe(3);
			expect(read.text).toContain("Quarterly review");
			expect(read.text).toContain("Three");
			expect(read.text).not.toContain("secret note");
		}, 90_000);

		it("prints the speaker notes on pages of their own when asked", async () => {
			const { html } = await buildStaticPrintDocument({ content: MD_DECK, notes: true });
			const read = await readPdf(await print(html));
			expect(read.pages).toBe(4);
			expect(read.text).toContain("secret note");
		}, 90_000);
	});
}
