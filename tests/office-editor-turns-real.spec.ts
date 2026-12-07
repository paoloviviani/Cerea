/**
 * Turn-based editing against a REAL Euro-Office container (ADR 0135 amendment), by hand on a
 * developer's machine: never in CI, skipped unless E2E_REAL_DS_URL is set. Setup as for
 * tests/office-editor-real.spec.ts (container, secret file, E2E_REAL_DS_SHOTS for the screenshots).
 *
 * The user types in the real editor with the real keyboard, a numbered word at a time, and goes on
 * typing right up to the moment the assistant takes the file. The assistant is the mock model plus
 * the mock document service (which answers a real, openable Word file). What this proves is the
 * editor's side: reading with the note, nothing the user typed lost, editing again afterwards.
 */
import { unzipSync, strFromU8 } from "fflate";
import { GridFSBucket, ObjectId, type Db } from "mongodb";
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, waitForHydration } from "./fixtures.ts";
import { MOCK_DOCUMENTS_PORT } from "./mock-documents.ts";
import { NAME, seed } from "./real-seed.ts";
import { docx } from "./real-docx.ts";

const SHOTS = process.env.E2E_REAL_DS_SHOTS ?? "test-results";

test.skip(!process.env.E2E_REAL_DS_URL, "needs a real Euro-Office server (E2E_REAL_DS_URL)");

const panel = (page: Page) => page.getByLabel("File panel", { exact: true });
const rowsOf = (db: Db, conversationId: ObjectId) =>
	db
		.collection("codeExecutionOutputs")
		.find({ conversationId, name: NAME })
		.sort({ version: 1 })
		.toArray();

/** The text of a stored version's document.xml. */
async function textOf(db: Db, row: Record<string, unknown>): Promise<string> {
	const bucket = new GridFSBucket(db, { bucketName: "codeOutputs" });
	const chunks: Buffer[] = [];
	for await (const chunk of bucket.openDownloadStream(row.gridFsId as ObjectId))
		chunks.push(chunk as Buffer);
	const files = unzipSync(new Uint8Array(Buffer.concat(chunks)));
	return strFromU8(files["word/document.xml"]).replace(/<[^>]+>/g, "");
}

const reply = {
	toolCalls: [
		{
			id: "call_edit",
			name: "doc_edit",
			arguments: JSON.stringify({
				file: NAME,
				operations: [{ op: "replace_text", find: "Closing", replace: "Final" }],
			}),
		},
	],
	content: ["Done", " with", " the", " edit", " just", " now", " and", " nothing", " else", "."],
	chunkDelayMs: 800,
	finishReason: "stop" as const,
};

async function ask(page: Page) {
	await page.getByPlaceholder("Ask anything").fill("change the closing paragraph in report.docx");
	await page.getByRole("button", { name: "Send message" }).click();
}

test("desktop: typing right up to the lock loses nothing; the editor is in reading with a note, then edits again", async ({
	page,
	request,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	test.setTimeout(300_000);
	const conversationId = await seed(db, seedConversation);
	await request.post(`http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/edit-result`, {
		data: { base64: docx("Closing paragraph. Edited by the assistant.").toString("base64") },
	});
	// The reply starts late: the tool call (and so the lock) comes while the user is typing.
	await mockOpenAI.setDefaultScenario({ ...reply, initialDelayMs: 7000 });

	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(`${E2E_APP_BASE}/conversation/${conversationId.toString()}`);
	await waitForHydration(page);
	await page.getByRole("button", { name: "Open files panel" }).click();
	await page
		.getByLabel("Files panel", { exact: true })
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.click();
	await expect(panel(page).locator("iframe")).toBeVisible({ timeout: 120_000 });
	await page.waitForTimeout(5000);
	await panel(page).getByTestId("office-editor-edit").click();
	await page.waitForTimeout(8000);
	const box = await panel(page).locator("iframe").boundingBox();
	if (!box) throw new Error("no editor frame");
	const focusEditor = async () => {
		await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
		await page.keyboard.press("Control+End");
	};
	await focusEditor();
	await page.screenshot({ path: `${SHOTS}/t1-01-editing.png` });

	// Ask, then go back into the editor and keep typing: one numbered word at a time, timed.
	await ask(page);
	await focusEditor();
	// The editor stops taking input the moment the page sees the lock: what counts is what was typed before.
	let lockSeenAt = Infinity;
	const typed: Array<{ word: string; at: number }> = [];
	const note = panel(page).getByTestId("office-editor-assistant-working");
	let shot = false;
	for (let n = 1; n <= 600 && Date.now() < lockSeenAt + 4500; n += 1) {
		const word = `w${String(n).padStart(3, "0")}`;
		await page.keyboard.type(`${word} `, { delay: 25 });
		typed.push({ word, at: Date.now() });
		if (n === 8) await page.screenshot({ path: `${SHOTS}/t1-01b-typing.png` });
		if (lockSeenAt === Infinity && (await note.count()) > 0) lockSeenAt = Date.now();
		if (!shot && lockSeenAt !== Infinity) {
			shot = true;
			await page.screenshot({ path: `${SHOTS}/t1-02-reading-with-note.png` });
		}
		await page.waitForTimeout(n % 5 === 0 ? 2500 : 60);
	}
	await expect(note).toBeVisible({ timeout: 60_000 });
	await page.screenshot({ path: `${SHOTS}/t1-03-note-after-typing.png` });

	// The turn ends: the note goes and the editor is open for editing again.
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
		"nothing else.",
		{ timeout: 120_000 }
	);
	await expect(note).toHaveCount(0, { timeout: 60_000 });
	await expect(panel(page).getByTestId("office-editor-edit")).toHaveCount(0);
	await page.waitForTimeout(8000);
	await page.screenshot({ path: `${SHOTS}/t1-04-editing-again.png` });

	await expect
		.poll(async () => (await rowsOf(db, conversationId)).map((r) => r.tool).slice(0, 3), {
			timeout: 60_000,
		})
		.toEqual(["doc_create", "office_editor", "doc_edit"]);
	const rows = await rowsOf(db, conversationId);
	expect(rows[1].summary).toBe("Before the assistant's changes");
	// Nothing typed before the editor went away is missing from the user's snapshot, and what is there is
	// a run of words from the start, without a gap.
	// The user's words are in "Before the assistant's changes" and, for the tail typed after the editor
	// last sent anything, in the version the editor's own close adds a few seconds later.
	await page.waitForTimeout(20_000);
	const editorRows = (await rowsOf(db, conversationId)).filter((r) => r.tool === "office_editor");
	const keptText = (await Promise.all(editorRows.map((r) => textOf(db, r))))
		.join(" ")
		.toLowerCase();
	const present = typed.filter((t) => keptText.includes(t.word));
	const beforeLock = typed.filter((t) => t.at < lockSeenAt - 300);
	const missing = beforeLock.filter((t) => !keptText.includes(t.word));
	console.log(
		`typed ${typed.length} words, ${beforeLock.length} of them before the page saw the lock; kept ${present.length}; missing among those: ${missing.length}`
	);
	expect(beforeLock.length).toBeGreaterThan(5);
	expect(missing).toEqual([]);
	// The assistant's version is on top, and the lock is gone.
	expect(await textOf(db, rows[2])).toContain("Edited by the assistant");
	const live = await db.collection("liveDocuments").findOne({ conversationId, name: NAME });
	expect(live?.turnLock).toBeUndefined();
});

test("desktop, typing without a single pause: the tail is kept as a side version, the assistant's result stays current", async ({
	page,
	request,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	test.setTimeout(300_000);
	const conversationId = await seed(db, seedConversation);
	await request.post(`http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/edit-result`, {
		data: { base64: docx("Closing paragraph. Edited by the assistant.").toString("base64") },
	});
	// The reply starts late: the tool call (and so the lock) comes while the user is typing.
	await mockOpenAI.setDefaultScenario({ ...reply, initialDelayMs: 7000 });

	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(`${E2E_APP_BASE}/conversation/${conversationId.toString()}`);
	await waitForHydration(page);
	await page.getByRole("button", { name: "Open files panel" }).click();
	await page
		.getByLabel("Files panel", { exact: true })
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.click();
	await expect(panel(page).locator("iframe")).toBeVisible({ timeout: 120_000 });
	await page.waitForTimeout(5000);
	await panel(page).getByTestId("office-editor-edit").click();
	await page.waitForTimeout(8000);
	const box = await panel(page).locator("iframe").boundingBox();
	if (!box) throw new Error("no editor frame");
	const focusEditor = async () => {
		await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
		await page.keyboard.press("Control+End");
	};
	await focusEditor();
	await page.screenshot({ path: `${SHOTS}/t1-01-editing.png` });

	// Ask, then go back into the editor and keep typing: one numbered word at a time, timed.
	await ask(page);
	await focusEditor();
	// The editor stops taking input the moment the page sees the lock: what counts is what was typed before.
	let lockSeenAt = Infinity;
	const typed: Array<{ word: string; at: number }> = [];
	const note = panel(page).getByTestId("office-editor-assistant-working");
	let shot = false;
	for (let n = 1; n <= 600 && Date.now() < lockSeenAt + 4500; n += 1) {
		const word = `w${String(n).padStart(3, "0")}`;
		await page.keyboard.type(`${word} `, { delay: 25 });
		typed.push({ word, at: Date.now() });
		if (n === 8) await page.screenshot({ path: `${SHOTS}/t1-01b-typing.png` });
		if (lockSeenAt === Infinity && (await note.count()) > 0) lockSeenAt = Date.now();
		if (!shot && lockSeenAt !== Infinity) {
			shot = true;
			await page.screenshot({ path: `${SHOTS}/t1-02-reading-with-note.png` });
		}
		await page.waitForTimeout(60);
	}
	await expect(note).toBeVisible({ timeout: 60_000 });
	await page.screenshot({ path: `${SHOTS}/t1-03-note-after-typing.png` });

	// The turn ends: the note goes and the editor is open for editing again.
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
		"nothing else.",
		{ timeout: 120_000 }
	);
	await expect(note).toHaveCount(0, { timeout: 60_000 });
	await expect(panel(page).getByTestId("office-editor-edit")).toHaveCount(0);
	await page.waitForTimeout(8000);
	await page.screenshot({ path: `${SHOTS}/t1-04-editing-again.png` });

	// The editor's own close reaches the server about ten seconds later. What the editor never sent
	// (typing with no pause at all) arrives as a side version, never the current one.
	await page.waitForTimeout(25_000);
	const rows = await rowsOf(db, conversationId);
	const side = rows.find((r) => r.sideVersion === true);
	const editorText = (
		await Promise.all(rows.filter((r) => r.tool === "office_editor").map((r) => textOf(db, r)))
	)
		.join(" ")
		.toLowerCase();
	const early = typed.filter((t) => t.at < lockSeenAt - 300);
	console.log(
		`continuous: ${typed.length} words typed, ${early.length} before the page saw the lock, kept in editor versions: ${typed.filter((t) => editorText.includes(t.word)).length}, early ones missing: ${early.filter((t) => !editorText.includes(t.word)).length}, rows ${rows.map((r) => r.tool).join(",")}, side version: ${side ? "yes" : "no"}`
	);
	if (side) {
		expect(side.snapshotLabel).toBe("Your unsaved typing, kept");
		await expect(panel(page).getByTestId("office-editor-typing-kept")).toBeVisible({
			timeout: 30_000,
		});
	}
	// The assistant's version is the newest and the working copy; the pane told the user once.
	const latest = rows.filter((r) => r.tool === "doc_edit").at(-1);
	const live = await db.collection("liveDocuments").findOne({ conversationId, name: NAME });
	expect(live?.workingSha).toBe(latest?.sha256);
	expect(live?.turnLock).toBeUndefined();
	await expect(panel(page).getByTestId("office-editor-typing-kept")).toBeVisible({
		timeout: 30_000,
	});
	await page.screenshot({ path: `${SHOTS}/t3-continuous-typing-kept.png` });
});

test("phone: the phone editor goes to its reading view with the note, then back, and what was typed is kept", async ({
	page,
	request,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	test.setTimeout(300_000);
	const conversationId = await seed(db, seedConversation);
	await request.post(`http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/edit-result`, {
		data: { base64: docx("Closing paragraph. Edited by the assistant.").toString("base64") },
	});
	await mockOpenAI.setDefaultScenario({ ...reply, initialDelayMs: 25_000 });

	await page.setViewportSize({ width: 393, height: 851 });
	await page.goto(`${E2E_APP_BASE}/conversation/${conversationId.toString()}`);
	await waitForHydration(page);
	await ask(page);
	await page.getByRole("button", { name: "Open files panel" }).click();
	await page
		.getByLabel("Files panel", { exact: true })
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.click();
	await expect(panel(page).locator("iframe")).toBeVisible({ timeout: 120_000 });
	await page.waitForTimeout(8000);
	await page.screenshot({ path: `${SHOTS}/t2-01-phone-reading.png` });
	// The phone editor's round pencil starts editing, then the keyboard types into the page.
	const box = await panel(page).locator("iframe").boundingBox();
	if (!box) throw new Error("no editor frame");
	await page.mouse.click(box.x + box.width - 36, box.y + box.height - 60);
	await page.waitForTimeout(2500);
	await page.screenshot({ path: `${SHOTS}/t2-02-phone-pencil.png` });
	await page.mouse.click(60, 219);
	await page.waitForTimeout(800);
	await page.keyboard.press("End");
	await page.screenshot({ path: `${SHOTS}/t2-02b-phone-cursor.png` });

	const typed: Array<{ word: string; at: number }> = [];
	let lockSeenAt = Infinity;
	const note = page.getByTestId("office-editor-assistant-working");
	for (let n = 1; n <= 900 && Date.now() < lockSeenAt + 4500; n += 1) {
		const word = `p${String(n).padStart(3, "0")}`;
		await page.keyboard.type(`${word} `, { delay: 25 });
		typed.push({ word, at: Date.now() });
		if (lockSeenAt === Infinity && (await note.count()) > 0) lockSeenAt = Date.now();
		await page.waitForTimeout(n % 5 === 0 ? 2500 : 80);
	}
	await expect(note).toBeVisible({ timeout: 90_000 });
	await page.waitForTimeout(4000);
	await page.screenshot({ path: `${SHOTS}/t2-03-phone-note.png` });
	await expect(note).toHaveCount(0, { timeout: 180_000 });
	await page.waitForTimeout(8000);
	await page.screenshot({ path: `${SHOTS}/t2-04-phone-back.png` });

	await expect
		.poll(async () => (await rowsOf(db, conversationId)).map((r) => r.tool).slice(0, 3), {
			timeout: 60_000,
		})
		.toEqual(["doc_create", "office_editor", "doc_edit"]);
	await page.waitForTimeout(20_000);
	const editorRows = (await rowsOf(db, conversationId)).filter((r) => r.tool === "office_editor");
	const kept = (await Promise.all(editorRows.map((r) => textOf(db, r)))).join(" ").toLowerCase();
	const beforeLock = typed.filter((t) => t.at < lockSeenAt - 300);
	const missing = beforeLock.filter((t) => !kept.includes(t.word));
	console.log(
		`phone: typed ${typed.length} words, ${beforeLock.length} before the page saw the lock, kept ${typed.filter((t) => kept.includes(t.word)).length}, missing among the early ones: ${missing.length}`
	);
	expect(missing).toEqual([]);
});
