/**
 * The PDF viewer in the side pane, on the real build: pdf.js's viewer, its
 * worker and its data files all come from this origin, pages are drawn as they
 * are reached, and a link inside a file asks before it goes anywhere.
 */
import type { Page } from "playwright/test";
import type { Db, ObjectId } from "mongodb";
import { readFileSync } from "node:fs";
import { test, expect, E2E_APP_BASE } from "./fixtures.ts";
import { codeRunUpdates, finalAnswer, seedStoredFile, setUpdates } from "./fileCardSeed.ts";
import { minimalPdf } from "../src/lib/utils/minimalPdf.ts";

// Headless Chromium hides scrollbars by default; this viewer's layout depends on theirs.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

/** The data files are served under the pdf.js version the app was built with. */
const { version } = JSON.parse(
	readFileSync(new URL("../node_modules/pdfjs-dist/package.json", import.meta.url), "utf8")
) as { version: string };

type SeedFn = (input: {
	title?: string;
	messages?: Array<{ from: "system" | "user" | "assistant"; content: string }>;
}) => Promise<ObjectId>;

async function openPdfPanel(page: Page, db: Db, seedConversation: SeedFn, bytes: Uint8Array) {
	const cid = await seedConversation({
		title: "PDF",
		messages: [
			{ from: "system", content: "" },
			{ from: "user", content: "make a pdf" },
			{ from: "assistant", content: "Here it is." },
		],
	});
	const file = await seedStoredFile(db, cid, "report.pdf", Buffer.from(bytes));
	await setUpdates(db, cid, 2, [
		...codeRunUpdates("exec-1", { files: [file] }),
		finalAnswer("Here it is."),
	]);
	await page.goto(`${E2E_APP_BASE}/conversation/${cid}`);
	// A click before the page has hydrated does nothing: click until the panel is there.
	await expect(async () => {
		await page.getByRole("button", { name: "Open report.pdf in panel" }).click();
		await expect(page.getByTestId("pdf-viewer")).toBeVisible({ timeout: 2000 });
	}).toPass({ timeout: 30_000 });
	return page.getByTestId("pdf-viewer");
}

/** A one-page file of Japanese text in a font it does not embed: unreadable without pdf.js's character maps. */
function japanesePdf(): Uint8Array {
	const content = "BT /F1 36 Tf 40 120 Td <65E5672C8A9E> Tj ET";
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
		`<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
		"<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /UniJIS-UCS2-H /DescendantFonts [6 0 R] >>",
		"<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /FontDescriptor 7 0 R /DW 1000 >>",
		"<< /Type /FontDescriptor /FontName /HeiseiMin-W3 /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
	];
	let out = "%PDF-1.4\n";
	const offsets: number[] = [];
	objects.forEach((body, i) => {
		offsets.push(out.length);
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
	});
	const xref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return new TextEncoder().encode(out);
}

const textLayer = (page: Page, n: number) =>
	page.locator(`.cerea-pdf .page[data-page-number="${n}"] .textLayer`);

test("a long PDF reaches its last page, draws as it goes, and can be searched and copied", async ({
	page,
	context,
	db,
	seedConversation,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const viewer = await openPdfPanel(
		page,
		db,
		seedConversation,
		minimalPdf(75, { text: { 1: "copy this line", 4: "needle here", 72: "needle again" } })
	);
	await expect(viewer.getByTestId("pdf-page-total")).toHaveText("/ 75", { timeout: 30_000 });
	await expect(textLayer(page, 1)).toContainText("copy this line");
	expect(await viewer.locator(".page canvas").count()).toBeLessThan(10);

	// Select the line with the mouse, as a user does, and copy it.
	await expect(viewer.locator('.page[data-page-number="1"] canvas')).toBeVisible();
	const line = textLayer(page, 1).getByText("copy this line");
	const box = await line.boundingBox();
	if (!box) throw new Error("no text on screen");
	// pdf.js keeps the selection where it was once the pointer leaves the line, so the
	// drag ends on its last letter.
	await page.mouse.move(box.x + 1, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 20 });
	await page.mouse.up();
	await page.keyboard.press("ControlOrMeta+c");
	await expect
		.poll(() => page.evaluate(() => navigator.clipboard.readText()))
		.toContain("copy this line");

	const number = viewer.getByRole("textbox", { name: "Page number" });
	await number.fill("75");
	await number.press("Enter");
	await expect(textLayer(page, 75)).toContainText("Page 75");
	await expect(viewer.locator('.page[data-page-number="75"] canvas')).toBeVisible();

	// The focus is in the viewer, so Ctrl+F opens its own search.
	await page.keyboard.press("ControlOrMeta+f");
	const search = viewer.getByRole("searchbox", { name: "Search in the PDF" });
	await expect(search).toBeFocused();
	await search.fill("needle");
	await expect(viewer.getByTestId("pdf-matches")).toHaveText(/[12] of 2/);
	await search.press("Enter");
	await expect(viewer.getByTestId("pdf-matches")).toHaveText(/[12] of 2/);
	// Escape closes the search, not the pane.
	await search.press("Escape");
	await expect(search).toHaveCount(0);
	await expect(viewer).toBeVisible();
});

test("a link in a PDF shows its address first, and an unsafe one does nothing", async ({
	page,
	context,
	db,
	seedConversation,
}) => {
	const viewer = await openPdfPanel(
		page,
		db,
		seedConversation,
		minimalPdf(1, {
			links: [
				{ action: "/S /URI /URI (https://example.com/paper)" },
				{ action: "/S /URI /URI (javascript:alert\\(1\\))" },
				{ action: "/S /Launch /F (calc.exe)" },
			],
		})
	);
	const link = viewer.locator('.annotationLayer a[title="https://example.com/paper"]');
	await expect(link).toBeVisible({ timeout: 30_000 });
	let dialogs = 0;
	let popups = 0;
	page.on("dialog", () => dialogs++);
	context.on("page", () => popups++);
	const url = page.url();

	// Every other box on the page where the unsafe links were drawn: a real click.
	const pageBox = await viewer.locator(".page").first().boundingBox();
	if (!pageBox) throw new Error("no page");
	const scale = pageBox.height / 200;
	for (const y of [45, 70]) {
		await page.mouse.click(pageBox.x + 100 * scale, pageBox.y + pageBox.height - y * scale);
	}
	await expect(page.getByRole("heading", { name: "Open external link?" })).toHaveCount(0);

	await link.click({ button: "middle" });
	await link.click();
	await expect(page.getByRole("heading", { name: "Open external link?" })).toBeVisible();
	await expect(page.getByRole("dialog")).toContainText("https://example.com/paper");
	await page.getByRole("button", { name: "Cancel" }).click();
	await expect(page.getByRole("heading", { name: "Open external link?" })).toHaveCount(0);
	expect(dialogs).toBe(0);
	expect(popups).toBe(0);
	expect(page.url()).toBe(url);
});

test("the page settles when it is about as tall as the pane", async ({
	page,
	db,
	seedConversation,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	const viewer = await openPdfPanel(page, db, seedConversation, minimalPdf(1));
	await expect(textLayer(page, 1)).toContainText("Page 1", { timeout: 30_000 });
	const scroll = viewer.getByTestId("pdf-scroll");
	const box = () => scroll.evaluate((el) => [el.clientHeight, el.scrollHeight]);
	const [tall] = await box();
	// Short enough to overflow, so the scrollbar is there and the page is fitted beside it.
	await page.setViewportSize({ width: 1280, height: 350 });
	await page.waitForTimeout(500);
	const [, content] = await box();
	// Then just tall enough for that page, and not for one fitted to the whole width.
	await page.setViewportSize({ width: 1280, height: 800 - tall + content + 2 });
	await page.waitForTimeout(800);
	const widths = new Set<number>();
	for (let i = 0; i < 30; i++) {
		widths.add((await viewer.locator(".page").first().boundingBox())?.width ?? 0);
		await page.waitForTimeout(50);
	}
	expect([...widths]).toHaveLength(1);
});

test("select all and copy outside a PDF copies the page, not the PDF", async ({
	page,
	context,
	db,
	seedConversation,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await openPdfPanel(page, db, seedConversation, minimalPdf(2));
	await expect(textLayer(page, 1)).toContainText("Page 1", { timeout: 30_000 });
	await expect(textLayer(page, 2)).toContainText("Page 2");
	await page.getByText("make a pdf").click();
	await page.evaluate(() => navigator.clipboard.writeText("nothing yet"));
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.press("ControlOrMeta+c");
	await expect
		.poll(() => page.evaluate(() => navigator.clipboard.readText()))
		.toContain("make a pdf");
});

test("a note's name cannot make the page request anything", async ({
	page,
	db,
	seedConversation,
}) => {
	const requested: string[] = [];
	page.on("request", (request) => requested.push(request.url()));
	const viewer = await openPdfPanel(
		page,
		db,
		seedConversation,
		minimalPdf(1, {
			note: "Hello",
			noteName: "x#2F..#2F..#2F..#2F..#2F..#2Fapi#2Ffetch-url#3Furl=https:#2F#2Fevil.example#2Fb",
		})
	);
	const icon = viewer.getByRole("img", { name: "Note" });
	await expect
		.poll(() => icon.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 30_000 })
		.toBeGreaterThan(0);
	await page.waitForTimeout(500);
	const paths = requested.map((url) => new URL(url));
	expect(paths.filter((url) => /fetch-url|evil/.test(url.pathname + url.search))).toEqual([]);
	expect(
		paths.filter((url) => url.pathname.includes("/images/")).map((url) => url.pathname)
	).toEqual([`${E2E_APP_BASE}/pdfjs/${version}/images/annotation-note.svg`]);
});

test("media embedded in a PDF cannot make the page request anything", async ({
	page,
	db,
	seedConversation,
}) => {
	const requested: string[] = [];
	page.context().on("request", (request) => requested.push(request.url()));
	// The test server's own address: a playlist in a `blob:` URL has no base for a bare path.
	await page.goto(`${E2E_APP_BASE}/`);
	const probe = new URL("/api/pdf-media-probe", page.url()).href;
	const viewer = await openPdfPanel(page, db, seedConversation, minimalPdf(1, { media: probe }));
	// The button is hidden; a script's click stands for any other way to reach it.
	const play = viewer.locator(".mediaAnnotation .mediaPlayButton");
	await expect(play).toBeAttached({ timeout: 30_000 });
	await expect(play).toBeHidden();
	await play.dispatchEvent("click");
	await page.waitForTimeout(1500);
	expect(requested.filter((url) => url.includes("pdf-media-probe"))).toEqual([]);
	await expect(viewer.locator("audio[src], video[src]")).toHaveCount(0);
});

test("a note in a PDF has its icon and its words", async ({ page, db, seedConversation }) => {
	const viewer = await openPdfPanel(
		page,
		db,
		seedConversation,
		minimalPdf(1, { note: "Check this figure" })
	);
	const icon = viewer.getByRole("img", { name: "Note" });
	await expect(icon).toBeVisible({ timeout: 30_000 });
	// The icon is one of the files served from static/pdfjs/images/.
	await expect
		.poll(() => icon.evaluate((el: HTMLImageElement) => el.naturalWidth))
		.toBeGreaterThan(0);
	await icon.click();
	await expect(viewer.getByText("Check this figure")).toBeVisible();
	await expect(viewer.locator(".popupDate")).toContainText("2026");
	// Escape closes the note and leaves the pane.
	await page.keyboard.press("Escape");
	await expect(viewer.getByText("Check this figure")).toBeHidden();
	await expect(viewer).toBeVisible();
});

test("closing the pane while a PDF is loading leaves no error", async ({
	page,
	db,
	seedConversation,
}) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(String(error)));
	page.on("console", (message) => {
		// A test user's signed-out polls answer 401; the browser logs those by itself.
		if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) {
			errors.push(message.text());
		}
	});
	// Hold the worker back, so the pane is closed with the document still opening.
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route(/pdf\.worker/, async (route) => {
		await held;
		await route.continue().catch(() => {});
	});
	await openPdfPanel(page, db, seedConversation, minimalPdf(40));
	await expect(page.getByTestId("pdf-viewer").getByRole("status")).toBeVisible();
	await page
		.getByRole("button", { name: /^Close / })
		.last()
		.click();
	await expect(page.getByTestId("pdf-viewer")).toHaveCount(0);
	release();
	await page.waitForTimeout(1000);
	// And it opens and reads afterwards.
	await page.getByRole("button", { name: "Open report.pdf in panel" }).click();
	await expect(textLayer(page, 1)).toContainText("Page 1", { timeout: 30_000 });
	expect(errors).toEqual([]);
});

test("pdf.js reads its character maps and decoders from this origin", async ({
	page,
	db,
	seedConversation,
}) => {
	const origins = new Set<string>();
	const fetched: string[] = [];
	page.on("request", (request) => origins.add(new URL(request.url()).origin));
	page.context().on("response", (response) => {
		if (response.url().includes(`/pdfjs/${version}/`))
			fetched.push(`${response.status()} ${response.url()}`);
	});
	const viewer = await openPdfPanel(page, db, seedConversation, japanesePdf());
	await expect(textLayer(page, 1)).toContainText("日本語", { timeout: 30_000 });
	await viewer.getByRole("button", { name: "Search in the PDF" }).click();
	await viewer.getByRole("searchbox").fill("日本");
	await expect(viewer.getByTestId("pdf-matches")).toHaveText("1 of 1");
	for (const origin of origins) {
		if (origin.startsWith("http")) expect(origin).toBe(new URL(page.url()).origin);
	}
	for (const line of fetched) expect(line).toMatch(/^(200|304) /);
	for (const file of ["wasm/jbig2.wasm", "wasm/openjpeg.wasm", "standard_fonts/FoxitSymbol.pfb"]) {
		const response = await page.request.get(`${E2E_APP_BASE}/pdfjs/${version}/${file}`);
		expect(response.status(), file).toBe(200);
		if (file.endsWith(".wasm")) {
			expect(response.headers()["content-type"]).toContain("application/wasm");
		}
	}
	// No script-src in the app's policy stands between the worker and its wasm.
	expect((await page.reload())?.headers()["content-security-policy"] ?? "").not.toContain(
		"script-src"
	);
});

test.describe("on a phone", () => {
	test.use({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });

	test("the viewer fits the width without the page scrolling sideways", async ({
		page,
		db,
		seedConversation,
	}) => {
		const viewer = await openPdfPanel(
			page,
			db,
			seedConversation,
			minimalPdf(5, { outline: [{ title: "Last part", page: 5 }] })
		);
		await expect(textLayer(page, 1)).toContainText("Page 1", { timeout: 30_000 });
		const overflow = () =>
			viewer
				.getByTestId("pdf-scroll")
				.evaluate((el) => [
					el.scrollWidth - el.clientWidth,
					document.documentElement.scrollWidth - document.documentElement.clientWidth,
				]);
		await expect.poll(overflow).toEqual([0, 0]);
		// Every control of the toolbar is on screen.
		for (const button of await viewer.getByRole("toolbar").getByRole("button").all()) {
			const box = await button.boundingBox();
			expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
		}
		await viewer.getByRole("button", { name: "Contents" }).click();
		await viewer.getByRole("button", { name: "Last part" }).click();
		await expect(viewer.getByRole("textbox", { name: "Page number" })).toHaveValue("5");
	});
});
