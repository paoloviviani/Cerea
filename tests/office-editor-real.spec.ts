/**
 * The Office editor against a REAL Euro-Office container (ADR 0135), by hand on a developer's
 * machine: never in CI, skipped unless E2E_REAL_DS_URL is set. Start the container (v9.3.8, JWT on,
 * ALLOW_PRIVATE_IP_ADDRESS=true, its JWT secret in a file), then:
 *
 *   E2E_REAL_DS_URL=http://127.0.0.1:19211 E2E_REAL_DS_SECRET_FILE=/path/secret \
 *   E2E_REAL_DS_SHOTS=/path/to/screenshots npx playwright test tests/office-editor-real.spec.ts --project=chromium
 *
 * Real keyboard typing in the real editor; the app is the e2e build, the assistant is not involved
 * (the mock document service cannot produce a real file): this is the user's side of the live
 * document: working copy, "Save a version", the close.
 */
import { createHash } from "node:crypto";
import { GridFSBucket, ObjectId, type Db } from "mongodb";
import type { Page } from "playwright/test";
import {
	test,
	expect,
	E2E_APP_BASE,
	waitForHydration,
	type SeedConversationInput,
} from "./fixtures.ts";
import { docx } from "../coeditor/test/fixtures.mjs";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const NAME = "report.docx";
const SHOTS = process.env.E2E_REAL_DS_SHOTS ?? "test-results";

test.skip(!process.env.E2E_REAL_DS_URL, "needs a real Euro-Office server (E2E_REAL_DS_URL)");

async function seed(
	db: Db,
	seedConversation: (input?: SeedConversationInput) => Promise<ObjectId>
) {
	await db.collection("codeExecutionOutputs").deleteMany({});
	const conversationId = await seedConversation({
		title: "Quarterly report",
		messages: [
			{ from: "system", content: "" },
			{ from: "user", content: "make me a Word file" },
			{ from: "assistant", content: "Here is your file." },
		],
	});
	const bytes = docx();
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const bucket = new GridFSBucket(db, { bucketName: "codeOutputs" });
	const gridFsId = new ObjectId();
	await new Promise<void>((resolve, reject) => {
		const stream = bucket.openUploadStreamWithId(
			gridFsId,
			`${conversationId.toString()}-${sha256}`
		);
		stream.once("finish", () => resolve());
		stream.once("error", reject);
		stream.end(bytes);
	});
	await db.collection("codeExecutionOutputs").insertOne({
		_id: new ObjectId(),
		conversationId,
		sha256,
		name: NAME,
		mime: DOCX_MIME,
		size: bytes.byteLength,
		gridFsId,
		version: 1,
		tool: "doc_create",
		createdAt: new Date(),
	});
	await db.collection("conversations").updateOne(
		{ _id: conversationId },
		{
			$set: {
				"messages.2.updates": [
					{
						type: "codeExecution",
						subtype: "resolved",
						executionId: "e-1",
						outcome: { ok: true, stdout: "", stderr: "" },
						files: [{ name: NAME, size: bytes.byteLength, sha256 }],
					},
					{ type: "finalAnswer", text: "Here is your file.", interrupted: false },
				],
			},
		}
	);
	return conversationId;
}

const panel = (page: Page) => page.getByLabel("File panel", { exact: true });
const rowsOf = (db: Db, conversationId: ObjectId) =>
	db
		.collection("codeExecutionOutputs")
		.find({ conversationId, name: NAME })
		.sort({ version: 1 })
		.toArray();

test("typing in the real editor, Save a version, and closing: one named snapshot, then one for the close", async ({
	page,
	db,
	seedConversation,
}) => {
	test.setTimeout(240_000);
	const conversationId = await seed(db, seedConversation);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(`${E2E_APP_BASE}/conversation/${conversationId.toString()}`);
	await waitForHydration(page);
	await page.getByRole("button", { name: "Open files panel" }).click();
	await page
		.getByLabel("Files panel", { exact: true })
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.click();
	await expect(panel(page).locator("iframe")).toBeVisible({ timeout: 120_000 });
	await page.waitForTimeout(6000);
	await page.screenshot({ path: `${SHOTS}/m1-01-reading.png` });
	await panel(page).getByTestId("office-editor-edit").click();
	await page.waitForTimeout(8000);
	// Real keyboard into the real editor.
	const box = await panel(page).locator("iframe").boundingBox();
	if (!box) throw new Error("no editor frame");
	await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
	await page.keyboard.press("Control+End");
	await page.keyboard.type(" Typed by the user with the keyboard.", { delay: 50 });
	await page.waitForTimeout(1500);
	await page.screenshot({ path: `${SHOTS}/m1-02-typed.png` });
	// Typing is not an event: no version yet.
	expect(await rowsOf(db, conversationId)).toHaveLength(1);

	await panel(page).getByTestId("office-editor-save-version").click();
	await panel(page).getByTestId("office-editor-version-name").fill("Before the budget changes");
	await panel(page).getByTestId("office-editor-version-confirm").click();
	await expect
		.poll(async () => (await rowsOf(db, conversationId)).length, { timeout: 60_000 })
		.toBe(2);
	const rows = await rowsOf(db, conversationId);
	expect(JSON.stringify(rows[1])).toContain("Before the budget changes");
	await page.screenshot({ path: `${SHOTS}/m1-03-saved-a-version.png` });

	// More typing, then close: the last session closing with changes is one more snapshot.
	await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
	await page.keyboard.press("Control+End");
	await page.keyboard.type(" And a little more.", { delay: 50 });
	await page.waitForTimeout(1500);
	await panel(page).getByTitle("Close panel (Esc)").click();
	await expect
		.poll(async () => (await rowsOf(db, conversationId)).length, { timeout: 90_000 })
		.toBe(3);
	const all = await rowsOf(db, conversationId);
	expect(all.map((r) => r.tool)).toEqual(["doc_create", "office_editor", "office_editor"]);
	await page.screenshot({ path: `${SHOTS}/m1-04-closed.png` });
});
