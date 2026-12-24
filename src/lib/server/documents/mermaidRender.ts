/**
 * Mermaid diagrams as pictures, for the exports of a native document (Word, both PDFs) and the shared
 * document page. Mermaid needs a browser's DOM, so the drawing is done by the stack's boxed browser (the
 * `fetch` profile: Playwright's Chromium with its own sandbox, on a network of its own), the one the
 * slides PDF already uses. Why this one: Gotenberg's Chromium runs without JavaScript by design, a
 * Node-side DOM cannot measure text so layouts come out wrong, and a client-side render would have to be
 * sent with every download link (and would miss every export that does not start in the page).
 *
 * The page is a hostile place on purpose: the document is handed over with `route.fulfill` (nothing is
 * fetched, no credentials), every other request is aborted, the page's policy allows only the two scripts
 * served here (no inline script or handler), the diagram source reaches the page as data
 * (`page.evaluate` arguments), never as markup, and Mermaid runs with the same settings as the pages of
 * the app (`utils/mermaid/config.ts`: strict, no click callbacks, no HTML labels). The library is the
 * bundled one from `node_modules`: nothing comes from the internet.
 *
 * Where no renderer is deployed the caller keeps the diagram as source and says so in the export's notes.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Browser } from "playwright";
import { logger } from "#lib/server/logger.ts";
import { MAX_DIAGRAM_CHARS, mermaidSetup } from "#lib/utils/mermaid/config.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/** Diagrams in one export (they count as pictures for the converters, which take 20). */
export const MAX_DIAGRAMS = 20;
export const DIAGRAM_TIMEOUT_MS = 60_000;
/** A drawn diagram is at most this wide in CSS pixels (it is shown at twice that in the file). */
const MAX_WIDTH = 2400;
const MAX_CONCURRENT = 2;
const PAGE_URL = "https://diagram.invalid/";

export type DiagramPicture =
	| { ok: true; png: Buffer; width: number; height: number; svg?: string }
	| { ok: false; error: string };

export class DiagramRendererUnavailable extends Error {}
/** As many diagrams as the renderer takes at once are being drawn. */
export class DiagramRendererBusy extends DiagramRendererUnavailable {}

let active = 0;

export function isDiagramRendererConfigured(): boolean {
	return (appConfig.PLAYWRIGHT_WS_ENDPOINT || "").trim() !== "";
}

let libraryText: string | undefined;
function library(): string {
	if (libraryText !== undefined) return libraryText;
	let file: string;
	try {
		file = createRequire(import.meta.url).resolve("mermaid/dist/mermaid.min.js");
	} catch {
		file = path.join(process.cwd(), "node_modules", "mermaid", "dist", "mermaid.min.js");
	}
	libraryText = readFileSync(file, "utf8");
	return libraryText;
}

/** The page's own script: draws each source at its natural size into its own box. */
const DRIVER = `
window.drawAll = async function (sources, setup) {
	mermaid.initialize(setup);
	const results = [];
	for (let i = 0; i < sources.length; i++) {
		const box = document.createElement("div");
		box.id = "d" + i;
		box.className = "box";
		document.body.appendChild(box);
		try {
			await mermaid.parse(sources[i]);
			const { svg } = await mermaid.render("diagram-" + i, sources[i]);
			box.innerHTML = svg;
			const el = box.querySelector("svg");
			const vb = el.viewBox && el.viewBox.baseVal;
			let w = vb && vb.width ? vb.width : el.getBoundingClientRect().width;
			let h = vb && vb.height ? vb.height : el.getBoundingClientRect().height;
			if (w > ${MAX_WIDTH}) { h = h * ${MAX_WIDTH} / w; w = ${MAX_WIDTH}; }
			el.removeAttribute("style");
			el.setAttribute("width", String(Math.ceil(w)));
			el.setAttribute("height", String(Math.ceil(h)));
			results.push({
				ok: true,
				width: Math.ceil(w),
				height: Math.ceil(h),
				svg: new XMLSerializer().serializeToString(el),
			});
		} catch (err) {
			const text = (err && err.message) || String(err || "");
			const line = text.split("\\n").map((s) => s.trim()).filter(Boolean)[0] || "";
			box.remove();
			const stray = document.getElementById("ddiagram-" + i);
			if (stray) stray.remove();
			results.push({ ok: false, error: line.replace(/[:\\s]+$/, "").slice(0, 200) });
		}
	}
	return results;
};
`;

const PAGE =
	`<!doctype html><html><head><meta charset="utf-8">` +
	`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${PAGE_URL}mermaid.js ${PAGE_URL}driver.js; style-src 'unsafe-inline'; img-src data:; font-src data:">` +
	`<style>html,body{margin:0;background:#fff}.box{display:block;width:max-content;padding:12px;background:#fff}</style>` +
	`</head><body><script src="${PAGE_URL}mermaid.js"></script><script src="${PAGE_URL}driver.js"></script></body></html>`;

async function connect(): Promise<Browser> {
	const endpoint = (appConfig.PLAYWRIGHT_WS_ENDPOINT || "").trim();
	if (!endpoint) throw new DiagramRendererUnavailable("No page renderer is configured");
	// Same pin as the fetch tool: connect() refuses a client of another minor version
	const { chromium } = await import("playwright");
	try {
		return await chromium.connect(endpoint, { timeout: 15_000 });
	} catch (err) {
		logger.warn({ err }, "diagram_renderer_connect_failed");
		throw new DiagramRendererUnavailable("Could not reach the page renderer");
	}
}

export interface RenderDiagramsOptions {
	timeoutMs?: number;
	/** How to get a browser; the default connects to the stack's renderer. */
	connectBrowser?: () => Promise<Browser>;
}

/**
 * One picture (PNG, light theme, white ground, twice the screen resolution) or one short error for each
 * source, in order. Throws `DiagramRendererUnavailable` when there is no renderer to ask.
 */
export async function renderDiagramPictures(
	sources: string[],
	options: RenderDiagramsOptions = {}
): Promise<DiagramPicture[]> {
	if (sources.length === 0) return [];
	const timeoutMs = options.timeoutMs ?? DIAGRAM_TIMEOUT_MS;
	if (active >= MAX_CONCURRENT) throw new DiagramRendererBusy("The renderer is busy");
	active++;
	let browser: Browser | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		browser = await (options.connectBrowser ?? connect)();
		const opened = browser;
		const work = (async (): Promise<DiagramPicture[]> => {
			const context = await opened.newContext({
				javaScriptEnabled: true,
				acceptDownloads: false,
				serviceWorkers: "block",
				viewport: { width: MAX_WIDTH + 100, height: 900 },
				deviceScaleFactor: 2,
			});
			await context.route("**/*", async (route) => {
				const url = route.request().url();
				const served: Record<string, [string, string]> = {
					[PAGE_URL]: ["text/html; charset=utf-8", PAGE],
					[`${PAGE_URL}mermaid.js`]: ["text/javascript", library()],
					[`${PAGE_URL}driver.js`]: ["text/javascript", DRIVER],
				};
				const hit = served[url];
				if (hit) {
					await route.fulfill({ status: 200, contentType: hit[0], body: hit[1] }).catch(() => {});
				} else {
					await route.abort("blockedbyclient").catch(() => {});
				}
			});
			const page = await context.newPage();
			await page.goto(PAGE_URL, { waitUntil: "load", timeout: timeoutMs });
			const drawn = await page.evaluate(
				([list, setup]) =>
					(
						window as unknown as { drawAll: (s: string[], c: unknown) => Promise<unknown[]> }
					).drawAll(list as string[], setup),
				[sources.map((s) => (s.length > MAX_DIAGRAM_CHARS ? "" : s)), mermaidSetup(false)] as const
			);
			const out: DiagramPicture[] = [];
			for (const [i, item] of (drawn as Array<Record<string, unknown>>).entries()) {
				if (sources[i].length > MAX_DIAGRAM_CHARS) {
					out.push({ ok: false, error: "The diagram is too long." });
				} else if (item.ok) {
					const png = await page.locator(`#d${i}`).screenshot({ type: "png" });
					out.push({
						ok: true,
						png,
						width: Number(item.width) + 24,
						height: Number(item.height) + 24,
						svg: String(item.svg ?? ""),
					});
				} else {
					out.push({ ok: false, error: String(item.error ?? "") });
				}
			}
			await context.close().catch(() => {});
			return out;
		})();
		work.catch(() => {});
		const limit = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new DiagramRendererUnavailable("Drawing the diagrams took too long")),
				timeoutMs
			);
		});
		return await Promise.race([work, limit]);
	} catch (err) {
		if (err instanceof DiagramRendererUnavailable) throw err;
		logger.warn({ err }, "diagram_render_failed");
		throw new DiagramRendererUnavailable("The page renderer failed");
	} finally {
		clearTimeout(timer);
		await browser?.close().catch(() => {});
		active--;
	}
}
