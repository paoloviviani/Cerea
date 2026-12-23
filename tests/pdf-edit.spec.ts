import { routeComputers } from "./computersStub";
/**
 * Editing a PDF in the side pane (ADR 0168 step 2), on the real build. The save endpoint is
 * answered here: the bytes the page sends are read back with pdf.js and stored as the next
 * version, the way the server answers.
 */
import superjson from "superjson";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Dialog, Locator, Page, Route } from "playwright/test";
import type { Db, ObjectId } from "mongodb";
import { test, expect, E2E_APP_BASE, waitForHydration } from "./fixtures.ts";
import { MOCK_DOCUMENTS_PORT } from "./mock-documents.ts";
import type { ScenarioSelector } from "./mock-openai.ts";
import {
	emptySignatureFieldPdf,
	ownerEncryptedPdf,
	plainPdf,
	signedPdf as serverSignedPdf,
} from "../src/lib/server/pdfEditor/testPdfs.ts";
import { hasNonFinitePosition } from "../src/lib/server/pdfEditor/positions.ts";
import {
	codeRunUpdates,
	finalAnswer,
	pngBytes,
	seedStoredFile,
	setUpdates,
} from "./fileCardSeed.ts";
import { minimalPdf, type MinimalPdfExtras } from "../src/lib/utils/minimalPdf.ts";
import { routeAgents } from "./agentsStub";

test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

type SeedFn = (input: {
	title?: string;
	messages?: Array<{ from: "system" | "user" | "assistant"; content: string }>;
}) => Promise<ObjectId>;

const SAVED = "Saved as a new version.";
const SAVED_OVER = `${SAVED} The newer version is also kept.`;

/** The pane's own version label, which it shows from a file's second saved version on. */
const versionLabel = (page: Page, number: number, total: number) =>
	page.getByText(`v${number} / ${total}`, { exact: true });

type SetScenario = (scenario: ScenarioSelector) => Promise<void>;

interface Saved {
	name: string;
	baseSha: string;
	messageId: string;
	bytes: Uint8Array;
}

async function seedPdf(db: Db, seedConversation: SeedFn, versions: Uint8Array[]) {
	const cid = await seedConversation({
		title: "PDF",
		messages: [
			{ from: "system", content: "" },
			{ from: "user", content: "make a pdf" },
			{ from: "assistant", content: "Here it is." },
		],
	});
	const updates = [];
	const files = [];
	for (const [i, bytes] of versions.entries()) {
		const file = await seedStoredFile(db, cid, "report.pdf", Buffer.from(bytes));
		files.push(file);
		updates.push(...codeRunUpdates(`exec-${i + 1}`, { files: [file] }));
	}
	await setUpdates(db, cid, 2, [...updates, finalAnswer("Here it is.")]);
	return { cid, files };
}

/** Answer the save endpoint; `reply` chooses what the server says. */
async function interceptSave(
	page: Page,
	db: Db,
	cid: ObjectId,
	reply?: (route: Route, saved: Saved) => Promise<boolean>
) {
	const saves: Saved[] = [];
	await page.route(`**/conversation/${cid}/pdf-edit`, async (route) => {
		const request = route.request();
		const form = await new Response(request.postDataBuffer() as Uint8Array<ArrayBuffer>, {
			headers: { "content-type": request.headers()["content-type"] },
		}).formData();
		const saved: Saved = {
			name: String(form.get("name")),
			baseSha: String(form.get("baseSha")),
			messageId: String(form.get("messageId")),
			bytes: new Uint8Array(await (form.get("file") as Blob).arrayBuffer()),
		};
		saves.push(saved);
		if (reply && (await reply(route, saved))) return;
		const file = await seedStoredFile(db, cid, saved.name, Buffer.from(saved.bytes));
		await route.fulfill({
			json: {
				name: saved.name,
				version: saves.length + 1,
				sha256: file.sha256,
				update: { messageId: saved.messageId, runKey: `edit-${saves.length}`, files: [file] },
			},
		});
	});
	return saves;
}

async function openPanel(page: Page, cid: ObjectId) {
	await page.goto(`${E2E_APP_BASE}/conversation/${cid}`);
	await expect(async () => {
		await page.getByRole("button", { name: "Open report.pdf in panel" }).last().click();
		await expect(page.getByTestId("pdf-viewer")).toBeVisible({ timeout: 2000 });
	}).toPass({ timeout: 30_000 });
	const viewer = page.getByTestId("pdf-viewer");
	await expect(viewer.locator(".textLayer").first()).toContainText("Page 1", { timeout: 30_000 });
	return viewer;
}

async function startEditing(page: Page, cid: ObjectId) {
	const viewer = await openPanel(page, cid);
	await viewer.getByTestId("pdf-edit").click();
	await expect(viewer.getByTestId("pdf-edit-bar")).toBeVisible();
	await expect(viewer.locator(".textLayer").first()).toContainText("Page 1", { timeout: 30_000 });
	return viewer;
}

/** The annotations and form values of the saved file, as pdf.js reads them. */
async function readPdf(bytes: Uint8Array) {
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
	const doc = await task.promise;
	const annotations = [];
	for (let n = 1; n <= doc.numPages; n++) {
		annotations.push(...(await (await doc.getPage(n)).getAnnotations()));
	}
	await task.destroy();
	return annotations;
}

/**
 * The text note of a saved one-page `minimalPdf` (300 x 200 points) beside a point clicked on the
 * page as it is on screen: how far to the right of the click its left edge is, and how far above
 * the click its top is, in points.
 */
async function noteAt(
	bytes: Uint8Array,
	page: { x: number; y: number; width: number; height: number },
	click: { x: number; y: number }
) {
	const note = (await readPdf(bytes)).find((a) => a.subtype === "FreeText");
	const rect: number[] = [...(note?.rect ?? [])];
	const [left, , , top] = rect;
	return {
		text: note?.contentsObj.str as string | undefined,
		// From the bytes too: pdf.js reads a rectangle of `NaN` back as zeros.
		finite:
			rect.length === 4 && rect.every(Number.isFinite) && !hasNonFinitePosition(Buffer.from(bytes)),
		right: left - ((click.x - page.x) / page.width) * 300,
		above: top - (200 - ((click.y - page.y) / page.height) * 200),
	};
}

/** pdf.js puts the first line of a note, in its 12 point text, at the click. */
function expectAtClick(note: Awaited<ReturnType<typeof noteAt>>) {
	expect(note.finite).toBe(true);
	expect(Math.abs(note.right)).toBeLessThan(5);
	expect(note.above).toBeGreaterThan(0);
	expect(note.above).toBeLessThan(18);
}

/**
 * Type in the text box just made, as a user would. pdf.js moves a box in the DOM, in a timer, on
 * every change of its position (not only when it is new), and the browser drops the focus for some
 * 15 ms while it does: letters sent within milliseconds of the click are lost, which no user can do.
 */
async function typeNote(page: Page, text: string) {
	await page.waitForTimeout(100);
	await expect(page.locator(".freeTextEditor .internal:focus")).toHaveCount(1);
	await page.keyboard.type(text);
}

/** The first page's drawing, without the border around it. */
async function pageBox(viewer: Locator) {
	const box = await viewer.locator(".page .canvasWrapper").first().boundingBox();
	if (!box) throw new Error("no page");
	return box;
}

/** The tool's row of colours moves the page down when it appears: wait for it before aiming. */
async function highlightTool(viewer: Locator, how: "click" | "tap" = "click") {
	await viewer.getByRole("button", { name: "Highlight", exact: true })[how]();
	await expect(viewer.getByRole("button", { name: "Yellow" })).toBeVisible();
}

/** Drag over a line of the text layer, as a user selects it. */
async function selectLine(page: Page, text: string) {
	const line = page.locator(".cerea-pdf .textLayer").getByText(text);
	await expect(line).toBeVisible();
	const box = await line.boundingBox();
	if (!box) throw new Error("no text on screen");
	await page.mouse.move(box.x + 1, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 20 });
	await page.mouse.up();
}

const extras: MinimalPdfExtras = { text: { 1: "highlight this line" } };

test("a highlight is saved as a new version of the file, which the pane then shows", async ({
	page,
	db,
	seedConversation,
}) => {
	const { cid, files } = await seedPdf(db, seedConversation, [minimalPdf(1, extras)]);
	const saves = await interceptSave(page, db, cid);
	const viewer = await startEditing(page, cid);
	const save = viewer.getByTestId("pdf-save");
	await expect(save).toBeDisabled();
	await highlightTool(viewer);
	await selectLine(page, "highlight this line");
	await expect(save).toBeEnabled();
	await expect(viewer.getByTestId("pdf-unsaved")).toBeVisible();
	// pdf.js's own buttons on the highlight keep their icons inside them.
	const own = viewer.locator(".editToolbar button.commentButton, .editToolbar button.comment");
	expect(
		await own.first().evaluate((button) => ({
			mask: getComputedStyle(button, "::before").maskImage !== "none",
			line: getComputedStyle(button).lineHeight,
		}))
	).toEqual({ mask: true, line: "normal" });
	await save.click();
	await expect(viewer.getByTestId("pdf-notice")).toHaveText(SAVED, { timeout: 30_000 });
	expect(saves).toHaveLength(1);
	expect(saves[0].name).toBe("report.pdf");
	expect(saves[0].baseSha).toBe(files[0].sha256);
	const annotations = await readPdf(saves[0].bytes);
	const marks = annotations.filter((a) => a.subtype === "Highlight");
	expect(marks).toHaveLength(1);
	// Over the small line (baseline at 120 points), not the title above it.
	expect(marks[0].rect[3]).toBeLessThan(135);
	// The pane moved to the saved version and is still editing it.
	await expect(versionLabel(page, 2, 2)).toBeVisible();
	await expect(viewer.getByTestId("pdf-edit-bar")).toBeVisible();
	await expect(save).toBeDisabled();
});

test("text typed on the page and a comment are in the saved file", async ({
	page,
	db,
	seedConversation,
}) => {
	const { cid } = await seedPdf(db, seedConversation, [minimalPdf(1, extras)]);
	const saves = await interceptSave(page, db, cid);
	const viewer = await startEditing(page, cid);
	await viewer.getByRole("button", { name: "Text", exact: true }).click();
	// The tool's row of colours moves the page down when it appears.
	await expect(viewer.getByRole("button", { name: "Black" })).toBeVisible();
	const box = await pageBox(viewer);
	const click = { x: box.x + box.width / 2, y: box.y + box.height * 0.8 };
	await page.mouse.click(click.x, click.y);
	await typeNote(page, "My remark");
	// Straight from a text box still being typed in to another tool.
	await highlightTool(viewer);
	await selectLine(page, "highlight this line");
	await viewer.getByRole("button", { name: "Comment", exact: true }).click();
	const dialog = page.getByTestId("pdf-comment-dialog");
	await dialog.getByRole("textbox").fill("Check this claim");
	await dialog.getByRole("button", { name: "Save comment" }).click();
	await viewer.getByTestId("pdf-save").click();
	await expect.poll(() => saves.length).toBe(1);
	const annotations = await readPdf(saves[0].bytes);
	expect(annotations.find((a) => a.subtype === "FreeText")?.contentsObj.str).toBe("My remark");
	expect(annotations.find((a) => a.subtype === "Highlight")?.contentsObj.str).toBe(
		"Check this claim"
	);
	const note = await noteAt(saves[0].bytes, box, click);
	expectAtClick(note);
});

test("a text note is saved where the page was clicked", async ({ page, db, seedConversation }) => {
	const { cid } = await seedPdf(db, seedConversation, [minimalPdf(1)]);
	const saves = await interceptSave(page, db, cid);
	const viewer = await startEditing(page, cid);
	await viewer.getByRole("button", { name: "Text", exact: true }).click();
	await expect(viewer.getByRole("button", { name: "Black" })).toBeVisible();
	const box = await pageBox(viewer);
	const click = { x: box.x + box.width * 0.4, y: box.y + box.height * 0.55 };
	await page.mouse.click(click.x, click.y);
	await typeNote(page, "Right here");
	await viewer.getByTestId("pdf-save").click();
	await expect.poll(() => saves.length).toBe(1);
	const note = await noteAt(saves[0].bytes, box, click);
	expect(note.text).toBe("Right here");
	expectAtClick(note);
});

test("a form is filled in on the page and saved", async ({ page, db, seedConversation }) => {
	const { cid } = await seedPdf(db, seedConversation, [minimalPdf(1, { field: "Ada" })]);
	const saves = await interceptSave(page, db, cid);
	const viewer = await openPanel(page, cid);
	// Reading shows the value as part of the page; nothing can be typed yet.
	await expect(viewer.locator(".annotationLayer input")).toHaveCount(0);
	await viewer.getByTestId("pdf-edit").click();
	const field = viewer.locator(".annotationLayer input");
	await field.fill("Grace Hopper");
	await expect(viewer.getByTestId("pdf-save")).toBeEnabled();
	await viewer.getByTestId("pdf-save").click();
	await expect.poll(() => saves.length).toBe(1);
	const annotations = await readPdf(saves[0].bytes);
	expect(annotations.find((a) => a.fieldName === "name")?.fieldValue).toBe("Grace Hopper");
});

test("a drawing and a typed signature are saved", async ({ page, db, seedConversation }) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const { cid } = await seedPdf(db, seedConversation, [minimalPdf(1)]);
	const saves = await interceptSave(page, db, cid);
	const viewer = await startEditing(page, cid);
	await viewer.getByRole("button", { name: "Draw", exact: true }).click();
	const box = await viewer.locator(".page").first().boundingBox();
	if (!box) throw new Error("no page");
	await page.mouse.move(box.x + 50, box.y + box.height * 0.7);
	await page.mouse.down();
	await page.mouse.move(box.x + 150, box.y + box.height * 0.8, { steps: 10 });
	await page.mouse.up();
	await expect(viewer.getByTestId("pdf-save")).toBeEnabled();
	await viewer.getByRole("button", { name: "Signature", exact: true }).click();
	const dialog = page.getByTestId("pdf-signature-dialog");
	await dialog.getByRole("textbox").fill("Ada Lovelace");
	await dialog.getByRole("button", { name: "Add signature" }).click();
	await expect(viewer.locator(".signatureEditor")).toBeVisible();
	await viewer.getByTestId("pdf-save").click();
	await expect.poll(() => saves.length).toBe(1);
	const annotations = await readPdf(saves[0].bytes);
	expect(annotations.filter((a) => a.subtype === "Ink").length).toBeGreaterThan(0);
	// Nothing of the signature is left in the browser's storage.
	const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
	expect(stored).not.toContain("Ada Lovelace");
	// Escape closes the signature dialog once, without an error. First the saved version has to
	// be open and its pages ready for editing: a tool picked before that opens no dialog.
	await expect(versionLabel(page, 2, 2)).toBeVisible();
	await expect(viewer.locator(".page .annotationEditorLayer").first()).toBeAttached();
	await viewer.getByRole("button", { name: "Signature", exact: true }).click();
	await expect(dialog).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("unsaved changes are asked about before they are lost, and kept when a save fails", async ({
	page,
	db,
	seedConversation,
}) => {
	const { cid } = await seedPdf(db, seedConversation, [minimalPdf(1, extras)]);
	let fail = true;
	const saves = await interceptSave(page, db, cid, async (route) => {
		if (!fail) return false;
		await route.fulfill({
			status: 400,
			json: { message: "The file could not be read.", reason: "not_pdf" },
		});
		return true;
	});
	const viewer = await startEditing(page, cid);
	await highlightTool(viewer);
	await selectLine(page, "highlight this line");
	await viewer.getByTestId("pdf-save").click();
	await expect(viewer.getByTestId("pdf-save-error")).toContainText("The file could not be read.");
	await expect(viewer.locator(".highlightEditor")).toHaveCount(1);
	await expect(viewer.getByTestId("pdf-save")).toBeEnabled();

	const asked: string[] = [];
	page.on("dialog", (dialog) => {
		asked.push(dialog.message());
		void dialog.dismiss();
	});
	await page
		.getByRole("button", { name: /^Close / })
		.last()
		.click();
	await expect(viewer.locator(".highlightEditor")).toHaveCount(1);
	await expect.poll(() => asked.length).toBe(1);
	// Navigating away inside the app asks too.
	await page.getByRole("link", { name: "New chat" }).first().click();
	await expect.poll(() => asked.length).toBe(2);
	await expect(viewer.locator(".highlightEditor")).toHaveCount(1);
	expect(asked).toEqual([
		"This PDF has changes that are not saved. Discard them?",
		"This PDF has changes that are not saved. Discard them?",
	]);

	fail = false;
	await viewer.getByTestId("pdf-save").click();
	await expect(viewer.getByTestId("pdf-notice")).toHaveText(SAVED);
	await expect(versionLabel(page, 2, 2)).toBeVisible();
	expect(saves).toHaveLength(2);
	await page
		.getByRole("button", { name: /^Close / })
		.last()
		.click();
	await expect(viewer).toHaveCount(0);
});

/** A PDF whose AcroForm has a signature field with a byte range. */
function signedPdf(): Uint8Array {
	const text = new TextDecoder("latin1").decode(minimalPdf(1, { field: "x" }));
	const changed = text.replace(
		"/FT /Tx /T (name) /V (x)",
		"/FT /Sig /T (name) /V << /Type /Sig /ByteRange [0 10 20 30] /Contents <00> >>"
	);
	return new TextEncoder().encode(changed);
}

test("a signed PDF and an encrypted one open read only, and so do older versions", async ({
	page,
	db,
	seedConversation,
}) => {
	const signed = await seedPdf(db, seedConversation, [signedPdf()]);
	let viewer = await openPanel(page, signed.cid);
	await expect(viewer.getByTestId("pdf-read-only")).toContainText("digitally signed");
	await expect(viewer.getByTestId("pdf-edit")).toHaveCount(0);

	const locked = await seedPdf(db, seedConversation, [encryptedPdf()]);
	await page.goto(`${E2E_APP_BASE}/conversation/${locked.cid}`);
	await expect(async () => {
		await page.getByRole("button", { name: "Open report.pdf in panel" }).click();
		await expect(page.getByTestId("pdf-viewer")).toBeVisible({ timeout: 2000 });
	}).toPass({ timeout: 30_000 });
	viewer = page.getByTestId("pdf-viewer");
	await expect(viewer.getByTestId("pdf-read-only")).toContainText("encrypted");
	await expect(viewer.getByTestId("pdf-edit")).toHaveCount(0);

	const versions = await seedPdf(db, seedConversation, [minimalPdf(1), minimalPdf(2)]);
	viewer = await openPanel(page, versions.cid);
	await expect(viewer.getByTestId("pdf-edit")).toBeVisible();
	await page.getByRole("button", { name: "Previous version" }).click();
	await expect(viewer.getByTestId("pdf-page-total")).toHaveText("/ 1");
	await expect(viewer.getByTestId("pdf-edit")).toHaveCount(0);
});

test("an open, edited PDF leaves the message box's keys and clipboard alone", async ({
	page,
	context,
	db,
	seedConversation,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const { cid } = await seedPdf(db, seedConversation, [minimalPdf(1, extras)]);
	const viewer = await startEditing(page, cid);
	await highlightTool(viewer);
	await selectLine(page, "highlight this line");
	await expect(viewer.locator(".highlightEditor")).toHaveCount(1);
	const composer = page
		.getByRole("textbox", { name: "Message" })
		.or(page.locator("textarea"))
		.last();
	await composer.click();
	await composer.pressSequentially("hello world");
	await page.keyboard.press("Backspace");
	await expect(composer).toHaveValue("hello worl");
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.press("ControlOrMeta+c");
	await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("hello worl");
	await page.keyboard.press("Delete");
	await expect(composer).toHaveValue("");
	await page.keyboard.press("ControlOrMeta+v");
	await expect(composer).toHaveValue("hello worl");
	await page.keyboard.press("ControlOrMeta+z");
	await expect(composer).not.toHaveValue("hello worl");
	// The highlight is still there.
	await expect(viewer.locator(".highlightEditor")).toHaveCount(1);
	// In the PDF, the same key undoes the highlight.
	await viewer.getByTestId("pdf-scroll").focus();
	await page.keyboard.press("ControlOrMeta+z");
	await expect(viewer.locator(".highlightEditor")).toHaveCount(0);
});

test("a submit button and pasted or dropped content make no request", async ({
	page,
	context,
	db,
	seedConversation,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const requested: string[] = [];
	page.on("request", (request) => requested.push(request.url()));
	const { cid } = await seedPdf(db, seedConversation, [buttonsPdf()]);
	const viewer = await startEditing(page, cid);
	const submit = viewer.locator(".buttonWidgetAnnotation");
	await expect(submit).toBeVisible();
	const url = page.url();
	await submit.click();
	// Pasted HTML, into a text box of the page.
	await viewer.getByRole("button", { name: "Text", exact: true }).click();
	const box = await viewer.locator(".page").first().boundingBox();
	if (!box) throw new Error("no page");
	await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.8);
	await page.evaluate(async () => {
		await navigator.clipboard.write([
			new ClipboardItem({
				"text/html": new Blob(['<img src="https://pdf-probe.invalid/pasted">hi'], {
					type: "text/html",
				}),
				"text/plain": new Blob(["hi"], { type: "text/plain" }),
			}),
		]);
	});
	await page.keyboard.press("ControlOrMeta+v");
	await expect(viewer.locator(".freeTextEditor .internal")).toContainText("hi");
	// Dropped HTML into the same box.
	await page.evaluate(() => {
		const transfer = new DataTransfer();
		transfer.setData("text/html", '<img src="https://pdf-probe.invalid/dropped">');
		document
			.querySelector(".freeTextEditor .internal")
			?.dispatchEvent(
				new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true })
			);
	});
	// A clipboard that names an address for pdf.js, pasted with no text box open: only then is
	// pdf.js's own paste handler listening.
	await highlightTool(viewer);
	await page.evaluate(() => {
		const clipboard = new DataTransfer();
		clipboard.setData(
			"application/pdfjs",
			JSON.stringify([
				{
					annotationType: 13,
					bitmapUrl: "https://pdf-probe.invalid/bitmap",
					rect: [10, 10, 60, 60],
					pageIndex: 0,
					rotation: 0,
				},
			])
		);
		document
			.querySelector(".cerea-pdf [data-testid=pdf-scroll]")
			?.dispatchEvent(
				new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true })
			);
	});
	await page.waitForTimeout(1500);
	expect(requested.filter((u) => /pdf-probe|submit-target/.test(u))).toEqual([]);
	expect(page.url()).toBe(url);
	await expect(page.getByRole("heading", { name: "Open external link?" })).toHaveCount(0);
});

/** A page with a button that submits the form to an address. */
function buttonsPdf(): Uint8Array {
	const text = new TextDecoder("latin1").decode(minimalPdf(1, { field: "x" }));
	const changed = text.replace(
		"/FT /Tx /T (name) /V (x)",
		"/FT /Btn /Ff 65536 /T (name) /A << /S /SubmitForm /F (https://pdf-probe.invalid/submit-target) >>"
	);
	return new TextEncoder().encode(changed);
}

/**
 * Watches the page area and the first page on every frame: while the user edits, neither may move
 * or change size, or the stroke under the pen goes wrong.
 */
async function watchArea(page: Page) {
	await page.evaluate(() => {
		const seen = { area: new Set<string>(), page: new Set<string>(), frames: 0 };
		const rect = (selector: string) => {
			const box = document.querySelector(selector)?.getBoundingClientRect();
			return box && box.width > 0
				? [box.x, box.y, box.width, box.height].map((n) => Math.round(n)).join(" ")
				: undefined;
		};
		const look = () => {
			const area = rect('[data-testid="pdf-scroll"]');
			const first = rect('[data-testid="pdf-scroll"] .page');
			if (area) seen.area.add(area);
			if (first) seen.page.add(first);
			seen.frames++;
			requestAnimationFrame(look);
		};
		look();
		Object.assign(window, { pdfSeen: seen });
	});
	const read = () =>
		page.evaluate(async () => {
			await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
			const seen = (
				window as unknown as {
					pdfSeen: { area: Set<string>; page: Set<string>; frames: number };
				}
			).pdfSeen;
			return { area: [...seen.area], page: [...seen.page], frames: seen.frames };
		});
	const first = await read();
	return {
		/** Nothing has moved since the watch began; `after` says what was just done. */
		async still(after: string) {
			const now = await read();
			expect({ after, area: now.area, page: now.page }).toEqual({
				after,
				area: first.area,
				page: first.page,
			});
		},
		/** A save opens the new version: forget what was seen of the page while it was drawn. */
		async forgetPage() {
			await page.evaluate(() =>
				(window as unknown as { pdfSeen: { page: Set<string> } }).pdfSeen.page.clear()
			);
		},
	};
}

/** Press, move and lift a finger (real touch events) or the mouse. */
async function pen(page: Page, touch: boolean) {
	if (!touch) {
		return {
			down: async (x: number, y: number) => {
				await page.mouse.move(x, y);
				await page.mouse.down();
			},
			move: (x: number, y: number) => page.mouse.move(x, y),
			up: () => page.mouse.up(),
		};
	}
	const session = await page.context().newCDPSession(page);
	const send = (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
		session.send("Input.dispatchTouchEvent", {
			type,
			touchPoints: type === "touchEnd" ? [] : [{ x, y }],
		});
	return {
		down: (x: number, y: number) => send("touchStart", x, y),
		move: (x: number, y: number) => send("touchMove", x, y),
		up: () => send("touchEnd"),
	};
}

async function nothingMovesWhileEditing(
	page: Page,
	db: Db,
	seedConversation: SeedFn,
	touch: boolean
) {
	const original = minimalPdf(1, extras);
	const { cid, files } = await seedPdf(db, seedConversation, [original]);
	let fail = true;
	const saves = await interceptSave(page, db, cid, async (route) => {
		if (!fail) return false;
		await route.fulfill({
			status: 400,
			json: { message: "The file could not be read.", reason: "not_pdf" },
		});
		return true;
	});
	const viewer = await startEditing(page, cid);
	const press = (target: Locator) => (touch ? target.tap() : target.click());
	const tool = (name: string) => press(viewer.getByRole("button", { name, exact: true }));
	const area = await watchArea(page);

	for (const name of ["Highlight", "Text", "Draw", "Select and fill in"]) {
		await tool(name);
		await expect(viewer.getByRole("button", { name, exact: true })).toHaveAttribute(
			"aria-pressed",
			"true"
		);
		await area.still(name);
	}
	// A notice comes, and goes with the next tool.
	await tool("Comment");
	await expect(viewer.getByTestId("pdf-notice")).toBeVisible();
	await area.still("a notice");
	await tool("Draw");
	await expect(viewer.getByTestId("pdf-notice")).toHaveCount(0);
	await area.still("the notice gone");

	// A stroke of many moves, slow enough for the viewer to see the change in the middle of it.
	const box = await pageBox(viewer);
	const from = { x: box.x + box.width * 0.2, y: box.y + box.height * 0.65 };
	const to = { x: box.x + box.width * 0.8, y: box.y + box.height * 0.85 };
	const finger = await pen(page, touch);
	const stroke = async (
		start: { x: number; y: number },
		end: { x: number; y: number },
		halfway?: () => Promise<void>
	) => {
		await finger.down(start.x, start.y);
		for (let i = 1; i <= 20; i++) {
			await finger.move(
				start.x + ((end.x - start.x) * i) / 20,
				start.y + ((end.y - start.y) * i) / 20
			);
			await page.waitForTimeout(20);
			if (i === 10) await halfway?.();
		}
		await area.still("during a stroke");
		await finger.up();
	};
	await stroke(from, to, async () => {
		await expect(viewer.getByTestId("pdf-unsaved")).toBeVisible();
		await area.still("the first stroke counted as a change");
	});
	await expect(viewer.getByTestId("pdf-save")).toBeEnabled();
	await area.still("a stroke");

	await press(viewer.getByRole("button", { name: "Undo" }));
	await expect(viewer.getByTestId("pdf-unsaved")).toHaveCount(0);
	await area.still("undo to clean");
	await press(viewer.getByRole("button", { name: "Redo" }));
	await expect(viewer.getByTestId("pdf-unsaved")).toBeVisible();
	await area.still("redo");

	// A newer version of the file arrives in the middle of a stroke.
	await stroke({ x: from.x, y: to.y }, { x: from.x + 40, y: to.y }, async () => {
		const newer = await seedStoredFile(db, cid, "report.pdf", Buffer.from(minimalPdf(2)));
		await setUpdates(db, cid, 2, [
			...codeRunUpdates("exec-1", { files: [files[0]] }),
			...codeRunUpdates("exec-2", { files: [newer] }),
			finalAnswer("Here it is."),
		]);
		// What the app does when it comes back to the front: it reads the conversation again.
		await page.evaluate(() => window.dispatchEvent(new Event("online")));
		await expect(viewer.getByTestId("pdf-newer")).toBeVisible({ timeout: 30_000 });
		await area.still("a newer version during a stroke");
	});
	await expect(viewer.getByTestId("pdf-page-total")).toHaveText("/ 1");

	await press(viewer.getByTestId("pdf-save"));
	await expect(viewer.getByTestId("pdf-save-error")).toContainText("could not be read");
	await area.still("a failed save");
	await press(viewer.getByTestId("pdf-save-error").getByRole("button", { name: "Close" }));
	await expect(viewer.getByTestId("pdf-save-error")).toHaveCount(0);
	await press(viewer.getByTestId("pdf-newer").getByRole("button", { name: "Close" }));
	await expect(viewer.getByTestId("pdf-newer")).toHaveCount(0);
	await area.still("closing the messages");

	fail = false;
	await press(viewer.getByTestId("pdf-save"));
	await expect(viewer.getByTestId("pdf-notice")).toHaveText(SAVED, { timeout: 30_000 });
	await expect(viewer.locator(".textLayer").first()).toContainText("Page 1");
	await area.forgetPage();
	await area.still("saving");
	// The notice goes by itself.
	await expect(viewer.getByTestId("pdf-notice")).toHaveCount(0, { timeout: 15_000 });
	await area.still("the notice going");

	await tool("Signature");
	await press(page.getByTestId("pdf-signature-dialog").getByRole("button", { name: "Cancel" }));
	await area.still("Signature");
	// The stroke in the file is where the pointer went, in points of the 300 x 200 page.
	const ink = (await readPdf(saves[1].bytes)).filter((a) => a.subtype === "Ink");
	const points: number[] = ink.flatMap((a) => a.inkLists.flatMap((list: number[]) => [...list]));
	const xs = points.filter((_, i) => i % 2 === 0);
	const ys = points.filter((_, i) => i % 2 === 1);
	const inPage = (p: { x: number; y: number }) => ({
		x: ((p.x - box.x) / box.width) * 300,
		y: 200 - ((p.y - box.y) / box.height) * 200,
	});
	expect(Math.abs(Math.min(...xs) - inPage(from).x)).toBeLessThan(5);
	expect(Math.abs(Math.max(...xs) - inPage(to).x)).toBeLessThan(5);
	expect(Math.abs(Math.max(...ys) - inPage(from).y)).toBeLessThan(5);
	expect(Math.abs(Math.min(...ys) - inPage(to).y)).toBeLessThan(5);
}

test("a card that comes under the pen does not cut the stroke", async ({
	page,
	db,
	seedConversation,
}) => {
	const { cid, files } = await seedPdf(db, seedConversation, [minimalPdf(1)]);
	const saves = await interceptSave(page, db, cid);
	const viewer = await startEditing(page, cid);
	await viewer.getByRole("button", { name: "Draw", exact: true }).click();
	// Zoomed until the page reaches under where the card comes: the bottom of the area.
	const area = await viewer.getByTestId("pdf-scroll").boundingBox();
	if (!area) throw new Error("no page area");
	const bottom = area.y + area.height;
	await expect(async () => {
		const box = await pageBox(viewer);
		if (box.y + box.height < bottom) await viewer.getByRole("button", { name: "Zoom in" }).click();
		expect((await pageBox(viewer)).y + (await pageBox(viewer)).height).toBeGreaterThan(bottom);
	}).toPass();

	// Down the middle, from above the card's place to near the bottom of the area.
	const x = area.x + area.width / 2;
	const from = bottom - 140;
	const to = bottom - 20;
	const box = await pageBox(viewer);
	await page.mouse.move(x, from);
	await page.mouse.down();
	const newer = await seedStoredFile(db, cid, "report.pdf", Buffer.from(minimalPdf(2)));
	await setUpdates(db, cid, 2, [
		...codeRunUpdates("exec-1", { files: [files[0]] }),
		...codeRunUpdates("exec-2", { files: [newer] }),
		finalAnswer("Here it is."),
	]);
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	const card = viewer.getByTestId("pdf-newer");
	await expect(card).toBeVisible({ timeout: 30_000 });
	const at = await card.boundingBox();
	// The path does cross it.
	expect(at && at.x < x && x < at.x + at.width && from < at.y && at.y < to).toBe(true);
	for (let y = from; y <= to; y += 6) await page.mouse.move(x, y);
	await page.mouse.up();

	// With the pen up the card takes presses again.
	await card.getByRole("button", { name: "Close" }).click();
	await viewer.getByTestId("pdf-save").click();
	await expect.poll(() => saves.length).toBe(1);
	const ink = (await readPdf(saves[0].bytes)).filter((a) => a.subtype === "Ink");
	const points: number[] = ink.flatMap((a) => a.inkLists.flatMap((list: number[]) => [...list]));
	const ys = points.filter((_, i) => i % 2 === 1);
	// The end of the stroke, in points of the 300 x 200 page: nothing of it was lost.
	const end = 200 - ((to - box.y) / box.height) * 200;
	expect(Math.abs(Math.min(...ys) - end)).toBeLessThan(5);
});

test("nothing moves the page while it is edited", async ({ page, db, seedConversation }) => {
	await nothingMovesWhileEditing(page, db, seedConversation, false);
});

test.describe("on a phone", () => {
	test.use({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });

	test("nothing moves the page while it is edited", async ({ page, db, seedConversation }) => {
		await nothingMovesWhileEditing(page, db, seedConversation, true);
	});

	test("a finger draws on the page", async ({ page, db, seedConversation }) => {
		const { cid } = await seedPdf(db, seedConversation, [minimalPdf(1)]);
		const viewer = await startEditing(page, cid);
		await viewer.getByRole("button", { name: "Draw", exact: true }).tap();
		await expect(viewer.getByRole("button", { name: "Black" })).toBeVisible();
		const box = await viewer.locator(".page").first().boundingBox();
		if (!box) throw new Error("no page");
		// Real touch events: Playwright's `touchscreen` can only tap.
		const touch = await page.context().newCDPSession(page);
		const send = (type: "touchStart" | "touchMove" | "touchEnd", x: number, y: number) =>
			touch.send("Input.dispatchTouchEvent", {
				type,
				touchPoints: type === "touchEnd" ? [] : [{ x, y }],
			});
		const y = box.y + box.height * 0.7;
		await send("touchStart", box.x + 40, y);
		for (let i = 1; i <= 10; i++) await send("touchMove", box.x + 40 + i * 15, y + (i % 2) * 20);
		await send("touchEnd", 0, 0);
		await expect(viewer.getByTestId("pdf-save")).toBeEnabled();
	});

	test("a tap with the Text tool is ready for typing", async ({ page, db, seedConversation }) => {
		const { cid } = await seedPdf(db, seedConversation, [minimalPdf(1)]);
		const saves = await interceptSave(page, db, cid);
		const viewer = await startEditing(page, cid);
		await viewer.getByRole("button", { name: "Text", exact: true }).tap();
		await expect(viewer.getByRole("button", { name: "Black" })).toBeVisible();
		const box = await pageBox(viewer);
		const tap = { x: box.x + box.width * 0.3, y: box.y + box.height * 0.6 };
		await page.touchscreen.tap(tap.x, tap.y);
		await typeNote(page, "Typed on a phone");
		await viewer.getByTestId("pdf-save").tap();
		await expect.poll(() => saves.length).toBe(1);
		const note = await noteAt(saves[0].bytes, box, tap);
		expect(note.text).toBe("Typed on a phone");
		expectAtClick(note);
	});

	test("every editing control is on screen and a highlight can be made", async ({
		page,
		db,
		seedConversation,
	}) => {
		const { cid } = await seedPdf(db, seedConversation, [minimalPdf(1, extras)]);
		const viewer = await startEditing(page, cid);
		for (const button of await viewer.getByRole("toolbar").getByRole("button").all()) {
			const box = await button.boundingBox();
			expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
		}
		await highlightTool(viewer, "tap");
		await selectLine(page, "highlight this line");
		await expect(viewer.getByTestId("pdf-save")).toBeEnabled();
	});
});

/**
 * A one-page file encrypted with an empty user password (RC4, 40 bit): it opens with no
 * question, as a file with only an owner password does.
 */
function encryptedPdf(): Uint8Array {
	const pad = Buffer.from(
		"28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A",
		"hex"
	);
	const id = Buffer.alloc(16, 7);
	const md5 = (...parts: Buffer[]) => createHash("md5").update(Buffer.concat(parts)).digest();
	const rc4 = (key: Buffer, data: Buffer) => {
		const s = Array.from({ length: 256 }, (_, i) => i);
		for (let i = 0, j = 0; i < 256; i++) {
			j = (j + s[i] + key[i % key.length]) & 255;
			[s[i], s[j]] = [s[j], s[i]];
		}
		let i = 0;
		let j = 0;
		return Buffer.from(
			data.map((byte) => {
				i = (i + 1) & 255;
				j = (j + s[i]) & 255;
				[s[i], s[j]] = [s[j], s[i]];
				return byte ^ s[(s[i] + s[j]) & 255];
			})
		);
	};
	const owner = rc4(md5(pad).subarray(0, 5), pad);
	const permissions = Buffer.from([0xfc, 0xff, 0xff, 0xff]);
	const key = md5(pad, owner, permissions, id).subarray(0, 5);
	const user = rc4(key, pad);
	const content = "BT /F1 36 Tf 40 140 Td (Page 1) Tj ET";
	const streamKey = md5(key, Buffer.from([4, 0, 0, 0, 0])).subarray(0, 10);
	const hex = (b: Buffer) => `<${b.toString("hex")}>`;
	const objects: Buffer[] = [
		Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
		Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
		Buffer.from(
			"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>"
		),
		Buffer.concat([
			Buffer.from(`<< /Length ${content.length} >>\nstream\n`),
			rc4(streamKey, Buffer.from(content)),
			Buffer.from("\nendstream"),
		]),
		Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
		Buffer.from(`<< /Filter /Standard /V 1 /R 2 /O ${hex(owner)} /U ${hex(user)} /P -4 >>`),
	];
	let out = Buffer.from("%PDF-1.4\n");
	const offsets: number[] = [];
	objects.forEach((body, i) => {
		offsets.push(out.length);
		out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
	});
	const xref = out.length;
	let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) tail += `${String(offset).padStart(10, "0")} 00000 n \n`;
	tail += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 6 0 R /ID [${hex(id)} ${hex(id)}] >>\nstartxref\n${xref}\n%%EOF\n`;
	return new Uint8Array(Buffer.concat([out, Buffer.from(tail)]));
}

/**
 * The same, on the real server: nothing here answers the save for it. The PDFs are attached in the
 * composer and sent, so the built server stores, checks and lists them.
 */
/** Screenshots to look at, only when `PDF_SHOTS` names a folder. */
async function shot(page: Page, name: string) {
	const dir = process.env.PDF_SHOTS;
	if (!dir) return;
	// Let dialogs finish fading, then repaint them: headless Chromium can hand back a stale frame.
	await page.waitForTimeout(600);
	const shown = (on: boolean) =>
		page.evaluate(async (on) => {
			for (const dialog of document.querySelectorAll<HTMLElement>('[role="dialog"]')) {
				(dialog.parentElement as HTMLElement).style.display = on ? "" : "none";
			}
			await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
		}, on);
	await shown(false);
	await page.screenshot();
	await shown(true);
	await page.screenshot({ path: `${dir}/${name}.png` });
}

/** Records, on every frame, how the Needs-you bar is positioned. */
async function watchBar(page: Page) {
	await page.evaluate(() => {
		const seen: string[] = [];
		const look = () => {
			const bar = document.querySelector('[data-testid="needs-you-inbox"]');
			const position = bar ? getComputedStyle(bar).position : "gone";
			if (!seen.includes(position)) seen.push(position);
			requestAnimationFrame(look);
		};
		look();
		Object.assign(window, { barSeen: seen });
	});
}

/** An agent on a computer that asks for something, and stops asking, when the test says so. */
async function agentAsks(page: Page) {
	const pending: unknown[] = [];
	const answer = (data: unknown) => (route: Route) =>
		route.fulfill({ contentType: "application/json", body: superjson.stringify(data) });
	await routeComputers(page, () => [
		{ id: "srv_e2e", name: "e2e box", status: "paired", online: true },
	]);
	await page.route("**/api/v2/code/v1/permissions/pending?*", (route) =>
		answer({ permissions: pending, questions: [] })(route)
	);
	await routeAgents(page, () => ({ agents: [] }));
	await page.route("**/api/v3/workspaces?*", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ items: [], nextCursor: null }),
		})
	);
	return {
		ask: () =>
			pending.push({
				sessionId: "agent_1",
				workspaceId: "ws_1",
				sessionTitle: "elsewhere",
				request: {
					id: "perm-1",
					sessionId: "agent_1",
					tool: "bash",
					title: "Run it",
					patterns: [],
					metadata: {},
					always: [],
				},
			}),
		done: () => pending.splice(0),
	};
}

test("an agent that asks, or stops asking, does not move the page under the pen", async ({
	page,
	db,
	seedConversation,
}) => {
	test.setTimeout(120_000);
	const agent = await agentAsks(page);
	const { cid } = await seedPdf(db, seedConversation, [minimalPdf(1)]);
	await interceptSave(page, db, cid);
	const viewer = await startEditing(page, cid);
	await viewer.getByRole("button", { name: "Draw" }).click();
	const box = await pageBox(viewer);
	const area = await watchArea(page);
	const draw = await pen(page, false);
	const bar = page.getByTestId("needs-you-inbox");

	await draw.down(box.x + 40, box.y + 60);
	await draw.move(box.x + 80, box.y + 60);
	agent.ask();
	await expect(bar).toBeVisible({ timeout: 30_000 });
	await draw.move(box.x + 120, box.y + 60);
	await area.still("an agent asked during a stroke");
	agent.done();
	await expect(bar).toHaveCount(0, { timeout: 30_000 });
	await draw.move(box.x + 160, box.y + 60);
	await draw.up();
	await area.still("the agent stopped asking");

	// It floats over the chat: it opens, can be answered, and still moves nothing.
	agent.ask();
	await expect(bar).toBeVisible({ timeout: 30_000 });
	await expect(bar).toHaveCSS("position", "absolute");
	await bar.getByRole("button", { name: /waiting for you/ }).click();
	const allow = bar.getByRole("button", { name: "Allow once" });
	await expect(allow).toBeVisible();
	const onTop = (target: Locator) =>
		target.evaluate((element) => {
			const { x, y, width, height } = element.getBoundingClientRect();
			return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
		});
	expect(await onTop(allow)).toBe(true);
	await area.still("the bar opened");

	// The pane covers it, also over the whole column.
	const pane = page.locator("aside", { has: viewer });
	const barBox = await bar.boundingBox();
	const paneBox = await pane.boundingBox();
	if (!barBox || !paneBox) throw new Error("no boxes");
	expect(barBox.x + barBox.width).toBeLessThanOrEqual(paneBox.x);
	// No view that shows a PDF offers Expand today, so the expanded pane's own box is put on it.
	const style = await pane.getAttribute("style");
	await pane.evaluate((element) => {
		element.style.cssText =
			"position: absolute; inset: 0.375rem 0; height: auto; margin: 0; width: auto; min-width: 0; max-width: none;";
	});
	expect(await onTop(allow)).toBe(false);
	await pane.evaluate((element, style) => (element.style.cssText = style ?? ""), style);
	await expect.poll(() => onTop(allow)).toBe(true);
	await bar.getByRole("button", { name: /waiting for you/ }).click();
	await bar.getByRole("button", { name: /waiting for you/ }).click();

	// A save opens the new version: the bar does not come back into the flow in between.
	// (The expanded box above did move the page: watch anew.)
	const after = await watchArea(page);
	await watchBar(page);
	await viewer.getByTestId("pdf-save").click();
	await expect(viewer.getByText(SAVED)).toBeVisible({ timeout: 30_000 });
	await expect(viewer.locator(".textLayer").first()).toContainText("Page 1");
	await expect(viewer.getByTestId("pdf-edit-bar")).toBeVisible();
	expect(await page.evaluate(() => (window as unknown as { barSeen: string[] }).barSeen)).toEqual([
		"absolute",
	]);
	await after.still("a save with the bar up");

	// The pane as wide as it goes: the bar narrows to the chat left beside it.
	const grip = pane.getByRole("separator");
	const gripBox = await grip.boundingBox();
	if (!gripBox) throw new Error("no grip");
	await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + 100);
	await page.mouse.down();
	await page.mouse.move(0, gripBox.y + 100, { steps: 5 });
	await page.mouse.up();
	await expect
		.poll(async () => {
			const [left, right] = [await bar.boundingBox(), await pane.boundingBox()];
			return !!left && !!right && left.x + left.width <= right.x && left.width < 300;
		})
		.toBe(true);
	await allow.scrollIntoViewIfNeeded();
	expect(await onTop(allow)).toBe(true);

	// Editing over: the bar is back in the flow, still open.
	await viewer.getByRole("button", { name: "Stop editing" }).click();
	await expect(bar).toHaveCSS("position", "relative");
	await expect(allow).toBeVisible();
});

test.describe("an attached PDF, saved for real", () => {
	// Asking for the mock resets it: an answer that an earlier spec set must not be given here.
	test.beforeEach(async ({ mockOpenAI }) => {
		void mockOpenAI;
	});

	const contract = () =>
		Buffer.from(minimalPdf(1, { text: { 1: "highlight this line" }, field: "Ada" }));

	async function send(page: Page, text: string, answer: string) {
		await page
			.getByRole("textbox", { name: "Message" })
			.or(page.locator("textarea"))
			.last()
			.fill(text);
		await page.getByRole("button", { name: "Send message" }).click();
		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(answer, {
			timeout: 60_000,
		});
		await expect(page.getByRole("button", { name: "Stop generating" })).toHaveCount(0);
	}

	/** Attach a PDF to a new chat, send it and wait for the answer. */
	async function attach(page: Page, bytes: Buffer, name = "contract.pdf") {
		await page.goto(`${E2E_APP_BASE}/`);
		await waitForHydration(page);
		await page.getByLabel("Upload file").setInputFiles({
			name,
			mimeType: "application/pdf",
			buffer: bytes,
		});
		await expect(page.getByText(name)).toBeVisible();
		await send(page, "read this", "Hello from the mock server.");
		return page.url().split("/").pop() ?? "";
	}

	/** Open the attachment chip of the n-th message that carries `name`. */
	async function openChip(page: Page, name = "contract.pdf", nth = 0) {
		await page
			.locator('[data-message-type="user"]')
			.getByRole("button")
			.filter({ hasText: name })
			.nth(nth)
			.click();
		const viewer = page.getByTestId("pdf-viewer");
		await expect(viewer.locator(".textLayer").first()).not.toBeEmpty({ timeout: 30_000 });
		return viewer;
	}

	async function edit(viewer: Locator) {
		await viewer.getByTestId("pdf-edit").click();
		await expect(viewer.getByTestId("pdf-edit-bar")).toBeVisible();
		await expect(viewer.locator(".textLayer").first()).toContainText("highlight this line", {
			timeout: 30_000,
		});
	}

	test("the Needs-you bar floats while an attachment is edited", async ({ page, mockOpenAI }) => {
		await mockOpenAI.setDefaultScenario("plainText");
		const agent = await agentAsks(page);
		await attach(page, contract());
		const viewer = await openChip(page);
		agent.ask();
		const bar = page.getByTestId("needs-you-inbox");
		await expect(bar).toHaveCSS("position", "relative", { timeout: 30_000 });
		await edit(viewer);
		await expect(bar).toHaveCSS("position", "absolute");
		// On a narrower window too, the chat's own top row stays free (a trial click hits it).
		await page.setViewportSize({ width: 1024, height: 720 });
		await page
			.getByRole("button", { name: "Open the In this chat panel" })
			.last()
			.click({ trial: true, timeout: 10_000 });
		// A save moves from the preview to the file panel: the bar floats through it.
		await highlight(page, viewer);
		await watchBar(page);
		await viewer.getByTestId("pdf-save").click();
		await expect(viewer.getByText(SAVED)).toBeVisible({ timeout: 30_000 });
		await expect(viewer.getByTestId("pdf-edit-bar")).toBeVisible();
		expect(await page.evaluate(() => (window as unknown as { barSeen: string[] }).barSeen)).toEqual(
			["absolute"]
		);
		await viewer.getByRole("button", { name: "Stop editing" }).click();
		await expect(bar).toHaveCSS("position", "relative");
	});

	async function highlight(page: Page, viewer: Locator) {
		await highlightTool(viewer);
		await selectLine(page, "highlight this line");
		await expect(viewer.getByTestId("pdf-save")).toBeEnabled();
	}

	async function comment(page: Page, viewer: Locator, text: string) {
		await viewer.getByRole("button", { name: "Comment", exact: true }).click();
		const dialog = page.getByTestId("pdf-comment-dialog");
		await dialog.getByRole("textbox").fill(text);
		await dialog.getByRole("button", { name: "Save comment" }).click();
	}

	async function downloaded(page: Page, click: () => Promise<void>): Promise<Buffer> {
		const [file] = await Promise.all([page.waitForEvent("download"), click()]);
		return readFile(await file.path());
	}

	const panelDownload = (page: Page) =>
		downloaded(page, () =>
			page
				.getByRole("link", { name: /^Download / })
				.last()
				.click()
		);

	/**
	 * Send the PDF and open it while the answer is still running: the viewer gets Edit when the
	 * answer ends, where it is.
	 */
	async function openWhileAnswering(
		page: Page,
		mockOpenAI: { setDefaultScenario: SetScenario; release: () => Promise<void> }
	) {
		await mockOpenAI.setDefaultScenario({
			// The answer is written only once the PDF is open.
			hold: true,
			content: ["Hello", " from", " the", " mock", " server", "."],
			chunkDelayMs: 10,
			finishReason: "stop",
		});
		await page.goto(`${E2E_APP_BASE}/`);
		await waitForHydration(page);
		await page.getByLabel("Upload file").setInputFiles({
			name: "contract.pdf",
			mimeType: "application/pdf",
			buffer: contract(),
		});
		await expect(page.getByText("contract.pdf")).toBeVisible();
		await page
			.getByRole("textbox", { name: "Message" })
			.or(page.locator("textarea"))
			.last()
			.fill("read this");
		await page.getByRole("button", { name: "Send message" }).click();
		const stop = page.getByRole("button", { name: "Stop generating" });
		await expect(stop).toBeVisible();
		const viewer = await openChip(page);
		// Still answering: the file is not stored yet, so it cannot be edited.
		await expect(stop).toHaveCount(1);
		await expect(viewer.getByTestId("pdf-edit")).toHaveCount(0);
		const drawn = await viewer.locator(".page canvas").first().elementHandle();
		await mockOpenAI.release();
		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
			"Hello from the mock server.",
			{ timeout: 60_000 }
		);
		await expect(viewer.getByTestId("pdf-edit")).toBeVisible({ timeout: 30_000 });
		// The same viewer and the same drawing: nothing was opened again.
		expect(await drawn?.evaluate((canvas) => canvas.isConnected)).toBe(true);
		return viewer;
	}

	async function highlightAndSave(page: Page, viewer: Locator, how: "click" | "tap") {
		await edit(viewer);
		await highlightTool(viewer, how);
		await selectLine(page, "highlight this line");
		await expect(viewer.getByTestId("pdf-save")).toBeEnabled();
		await viewer.getByTestId("pdf-save")[how]();
		await expect(viewer.getByTestId("pdf-notice")).toHaveText(SAVED, { timeout: 30_000 });
		await expect(viewer.locator(".highlightEditor, .highlightAnnotation")).not.toHaveCount(0);
		// The file panel gives the stored version.
		const stored = await readPdf(new Uint8Array(await panelDownload(page)));
		expect(stored.filter((a) => a.subtype === "Highlight")).toHaveLength(1);
	}

	test("a PDF opened while the answer is written gets Edit when it ends", async ({
		page,
		mockOpenAI,
	}) => {
		const viewer = await openWhileAnswering(page, mockOpenAI);
		await highlightAndSave(page, viewer, "click");
	});

	test.describe("on a phone", () => {
		test.use({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });

		test("the viewer stays open when the answer ends, gets Edit, and Back closes it", async ({
			page,
			mockOpenAI,
		}) => {
			const viewer = await openWhileAnswering(page, mockOpenAI);
			await highlightAndSave(page, viewer, "tap");
			// A real Back still closes the pane.
			await page.goBack();
			await expect(viewer).toHaveCount(0);
		});
	});

	test("is marked up, commented and filled, saved twice, and reopened", async ({
		page,
		mockOpenAI,
	}) => {
		await mockOpenAI.setDefaultScenario("plainText");
		const original = contract();
		const cid = await attach(page, original);
		let viewer = await openChip(page);
		await edit(viewer);
		await highlight(page, viewer);
		await comment(page, viewer, "Check this clause");
		await viewer.locator(".annotationLayer input").fill("Grace Hopper");
		await viewer.getByTestId("pdf-save").click();
		await expect(viewer.getByTestId("pdf-notice")).toHaveText(SAVED, { timeout: 30_000 });
		// The file panel now, still editing.
		await expect(viewer.getByTestId("pdf-edit-bar")).toBeVisible();
		await expect(page.getByRole("button", { name: "Open the newest version" })).toHaveCount(0);

		const second = await panelDownload(page);
		let annotations = await readPdf(new Uint8Array(second));
		expect(annotations.find((a) => a.subtype === "Highlight")?.contentsObj.str).toBe(
			"Check this clause"
		);
		expect(annotations.find((a) => a.fieldName === "name")?.fieldValue).toBe("Grace Hopper");

		// Again, from the version just saved: no "made meanwhile".
		await viewer.locator(".annotationLayer input").fill("Alan Turing");
		await viewer.getByTestId("pdf-save").click();
		await expect(versionLabel(page, 2, 2)).toBeVisible({ timeout: 30_000 });
		await expect(viewer.getByTestId("pdf-notice")).toHaveText(SAVED);
		await expect(viewer.locator(".textLayer").first()).toContainText("highlight this line");
		await shot(page, "saved-version-3");

		// After a reload, the attachment is as it was sent, read only, and leads to the newest.
		await page.reload();
		await waitForHydration(page);
		viewer = await openChip(page);
		await expect(page.getByTestId("pdf-newer-version")).toContainText("newer version");
		await shot(page, "older-attachment-read-only");
		await expect(viewer.getByTestId("pdf-edit")).toHaveCount(0);
		const first = await downloaded(page, () => page.getByTestId("file-download").last().click());
		expect(first.equals(original)).toBe(true);
		await page.getByRole("button", { name: "Open the newest version" }).click();
		await expect(viewer.locator(".highlightAnnotation")).toHaveCount(1, { timeout: 30_000 });
		await expect(viewer.getByTestId("pdf-edit")).toBeVisible();
		annotations = await readPdf(new Uint8Array(await panelDownload(page)));
		expect(annotations.filter((a) => a.subtype === "Highlight")).toHaveLength(1);
		expect(annotations.find((a) => a.fieldName === "name")?.fieldValue).toBe("Alan Turing");
		expect(cid).toMatch(/^[a-f0-9]{24}$/);
	});

	test("the assistant writes a version while the user marks: both are kept", async ({
		page,
		request,
		mockOpenAI,
	}) => {
		const control = `http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control`;
		await request.post(`${control}/reset`, { data: {} });
		await request.post(`${control}/edit-result`, {
			data: { base64: plainPdf("The assistant's own version").toString("base64") },
		});
		await mockOpenAI.setDefaultScenario("plainText");
		await attach(page, contract());
		const viewer = await openChip(page);
		await edit(viewer);
		await highlight(page, viewer);
		await expect(viewer.getByTestId("pdf-unsaved")).toBeVisible();

		await mockOpenAI.setDefaultScenario({
			toolCalls: [
				{
					id: "call_fill",
					name: "doc_edit",
					arguments: JSON.stringify({
						file: "contract.pdf",
						operations: [{ op: "fill_form", values: { name: "Bob" } }],
					}),
				},
			],
			content: ["Filled", " it", " in."],
			chunkDelayMs: 10,
			finishReason: "stop",
		});
		await send(page, "fill in the form", "Filled it in.");
		// The unsaved marks are still on screen.
		await expect(viewer.locator(".highlightEditor")).toHaveCount(1);
		await shot(page, "assistant-wrote-meanwhile-unsaved");
		await viewer.getByTestId("pdf-save").click();
		await expect(viewer.getByTestId("pdf-notice")).toHaveText(SAVED_OVER, { timeout: 30_000 });
		// The assistant's version is listed before the one just saved.
		await expect(versionLabel(page, 2, 2)).toBeVisible();
		const annotations = await readPdf(new Uint8Array(await panelDownload(page)));
		expect(annotations.filter((a) => a.subtype === "Highlight")).toHaveLength(1);
		await request.post(`${control}/reset`, { data: {} });
	});

	test("a second attachment of the same name is the editable one", async ({ page, mockOpenAI }) => {
		await mockOpenAI.setDefaultScenario("plainText");
		await attach(page, contract());
		await page.getByLabel("Upload file").setInputFiles({
			name: "contract.pdf",
			mimeType: "application/pdf",
			buffer: Buffer.from(minimalPdf(1, { text: { 1: "highlight this line" } })),
		});
		await send(page, "and this one", "Hello from the mock server.");

		let viewer = await openChip(page, "contract.pdf", 0);
		await expect(page.getByTestId("pdf-newer-version")).toContainText("attached later");
		await expect(viewer.getByTestId("pdf-edit")).toHaveCount(0);
		viewer = await openChip(page, "contract.pdf", 1);
		await expect(page.getByTestId("pdf-newer-version")).toHaveCount(0);
		await edit(viewer);
		await highlight(page, viewer);
		await viewer.getByTestId("pdf-save").click();
		await expect(viewer.getByTestId("pdf-notice")).toHaveText(SAVED, { timeout: 30_000 });
		const stored = await readPdf(new Uint8Array(await panelDownload(page)));
		expect(stored.filter((a) => a.subtype === "Highlight")).toHaveLength(1);
	});

	test("a form with an empty signature field can be edited and saved", async ({
		page,
		mockOpenAI,
	}) => {
		await mockOpenAI.setDefaultScenario("plainText");
		await attach(page, emptySignatureFieldPdf());
		const viewer = await openChip(page);
		await expect(viewer.getByTestId("pdf-read-only")).toHaveCount(0);
		await viewer.getByTestId("pdf-edit").click();
		await viewer.getByRole("button", { name: "Draw", exact: true }).click();
		const box = await viewer.locator(".page").first().boundingBox();
		if (!box) throw new Error("no page");
		await page.mouse.move(box.x + 50, box.y + box.height * 0.5);
		await page.mouse.down();
		await page.mouse.move(box.x + 150, box.y + box.height * 0.6, { steps: 10 });
		await page.mouse.up();
		await viewer.getByTestId("pdf-save").click();
		await expect(viewer.getByTestId("pdf-notice")).toHaveText(SAVED, { timeout: 30_000 });
		const stored = await readPdf(new Uint8Array(await panelDownload(page)));
		expect(stored.filter((a) => a.subtype === "Ink")).toHaveLength(1);
	});

	/** A PNG of a dark pen stroke on white, as a scanned signature is. */
	async function inkPng(page: Page): Promise<Buffer> {
		const url = await page.evaluate(() => {
			const canvas = Object.assign(document.createElement("canvas"), { width: 300, height: 100 });
			const context = canvas.getContext("2d") as CanvasRenderingContext2D;
			context.fillStyle = "#fff";
			context.fillRect(0, 0, 300, 100);
			context.lineWidth = 6;
			context.beginPath();
			context.moveTo(20, 70);
			context.bezierCurveTo(60, -20, 90, 130, 140, 50);
			context.bezierCurveTo(180, 0, 200, 110, 280, 40);
			context.stroke();
			return canvas.toDataURL("image/png");
		});
		return Buffer.from(url.split(",")[1], "base64");
	}

	/** What the browser does before closing the tab: true when a warning is registered. */
	const warnsOnClose = (page: Page) =>
		page.evaluate(() => {
			const event = new Event("beforeunload", { cancelable: true });
			window.dispatchEvent(event);
			return event.defaultPrevented;
		});

	test("an image with a description and a picture signature are saved", async ({
		page,
		mockOpenAI,
	}) => {
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		await mockOpenAI.setDefaultScenario("plainText");
		await attach(page, contract());
		const viewer = await openChip(page);
		await edit(viewer);
		expect(await warnsOnClose(page)).toBe(false);

		const chooser = page.waitForEvent("filechooser");
		await viewer.getByRole("button", { name: "Image", exact: true }).click();
		await (
			await chooser
		).setFiles({
			name: "stamp.png",
			mimeType: "image/png",
			buffer: pngBytes(200, 120),
		});
		const image = viewer.locator(".stampEditor");
		await expect(image.locator("canvas")).toBeVisible();
		// The picture alone, with nothing else touched, is a change to save.
		await expect(viewer.getByTestId("pdf-save")).toBeEnabled({ timeout: 5000 });
		await shot(page, "image-added");
		expect(await warnsOnClose(page)).toBe(true);
		await image.locator("button.altText").click();
		const alt = page.getByTestId("pdf-alt-dialog");
		await expect(alt.getByRole("button", { name: "Cancel" })).toBeVisible();
		await alt.getByRole("textbox").fill("The company stamp");
		await shot(page, "alt-text-dialog");
		await alt.getByRole("button", { name: "Save" }).click();
		await expect(alt).toHaveCount(0);
		await shot(page, "image-on-page");

		// Closing the plain preview, or another attachment click, would lose it: asked first.
		const asked: string[] = [];
		const dismiss = (dialog: Dialog) => {
			asked.push(dialog.message());
			void dialog.dismiss();
		};
		page.on("dialog", dismiss);
		await page
			.getByRole("button", { name: /^Close / })
			.last()
			.click();
		await expect.poll(() => asked.length).toBe(1);
		// The same attachment again changes nothing, and asks nothing.
		await page
			.locator('[data-message-type="user"]')
			.getByRole("button")
			.filter({ hasText: "contract.pdf" })
			.click();
		await expect(image).toBeVisible();
		expect(asked).toHaveLength(1);
		page.off("dialog", dismiss);

		await viewer.getByRole("button", { name: "Signature", exact: true }).click();
		const signature = page.getByTestId("pdf-signature-dialog");
		await signature.getByRole("button", { name: "Image" }).click();
		await signature.locator('input[type="file"]').setInputFiles({
			name: "signature.png",
			mimeType: "image/png",
			buffer: await inkPng(page),
		});
		await expect(signature.getByRole("button", { name: "Add signature" })).toBeEnabled();
		await shot(page, "image-signature-dialog");
		await signature.getByRole("button", { name: "Add signature" }).click();
		await expect(viewer.locator(".signatureEditor")).toBeVisible();
		await shot(page, "image-signature-on-page");

		await viewer.getByTestId("pdf-save").click();
		await expect(viewer.getByTestId("pdf-notice")).toHaveText(SAVED, { timeout: 30_000 });
		await expect(viewer.getByTestId("pdf-unsaved")).toHaveCount(0);
		// Saved: nothing to warn about any more.
		expect(await warnsOnClose(page)).toBe(false);
		const saved = await panelDownload(page);
		const annotations = await readPdf(new Uint8Array(saved));
		expect(annotations.filter((a) => a.subtype === "Stamp").length).toBeGreaterThanOrEqual(1);
		expect(saved.includes("/Alt (")).toBe(true);
		await shot(page, "saved-version-2");
		expect(errors).toEqual([]);
	});

	/** A save posted by the page itself, as a client that checks nothing would. */
	async function post(page: Page, cid: string, base: Buffer, bytes: Buffer) {
		const messageId = await page.evaluate(
			() =>
				[...document.querySelectorAll('[data-message-role="assistant"]')]
					.at(-1)
					?.getAttribute("data-message-id") ?? ""
		);
		return page.evaluate(
			async ({ url, baseSha, data, messageId }) => {
				const form = new FormData();
				const file = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
				form.set("file", new Blob([file], { type: "application/pdf" }), "contract.pdf");
				form.set("name", "contract.pdf");
				form.set("baseSha", baseSha);
				form.set("messageId", messageId);
				const res = await fetch(url, { method: "POST", body: form });
				return { status: res.status, body: await res.json() };
			},
			{
				url: `${E2E_APP_BASE}/conversation/${cid}/pdf-edit`,
				baseSha: createHash("sha256").update(base).digest("hex"),
				data: bytes.toString("base64"),
				messageId,
			}
		);
	}

	for (const [kind, fixture] of [
		["signed", serverSignedPdf],
		["encrypted", ownerEncryptedPdf],
	] as const) {
		test(`the server refuses a ${kind} file, as the base and as what is saved`, async ({
			page,
			mockOpenAI,
		}) => {
			await mockOpenAI.setDefaultScenario("plainText");
			const plain = plainPdf("A plain one");
			let cid = await attach(page, fixture());
			const viewer = await openChip(page);
			await expect(viewer.getByTestId("pdf-read-only")).toBeVisible();
			await expect(viewer.getByTestId("pdf-edit")).toHaveCount(0);
			expect(await post(page, cid, fixture(), plain)).toMatchObject({
				status: 400,
				body: { reason: kind },
			});

			cid = await attach(page, plain);
			expect(await post(page, cid, plain, fixture())).toMatchObject({
				status: 400,
				body: { reason: kind },
			});
			// The checker itself works in the built server: a good file is stored.
			expect(await post(page, cid, plain, contract())).toMatchObject({
				status: 200,
				body: { version: 2 },
			});
		});
	}
});
