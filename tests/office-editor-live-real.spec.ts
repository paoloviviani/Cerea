/**
 * The assistant editing a document the user has open and is typing in (ADR 0135 §3), against a REAL
 * Euro-Office container and the REAL co-editor service with its real headless Chromium, by hand on
 * a developer's machine: never in CI, skipped unless E2E_REAL_DS_URL and E2E_REAL_COEDITOR_URL are
 * set. The model is the e2e mock (a scripted `doc_edit` call); everything else is real: the user's
 * keyboard in the real editor, the participant, the document server's saves.
 *
 *   # the document server (v9.3.8, JWT on, ALLOW_PRIVATE_IP_ADDRESS=true) and the co-editor service:
 *   COEDITOR_TOKEN=$(cat token) COEDITOR_PORT=19292 COEDITOR_NO_SANDBOX=1 node coeditor/src/main.mjs
 *   E2E_REAL_DS_URL=http://127.0.0.1:19211 E2E_REAL_DS_SECRET_FILE=/path/secret \
 *   E2E_REAL_COEDITOR_URL=http://127.0.0.1:19292 E2E_REAL_COEDITOR_TOKEN_FILE=/path/token \
 *   E2E_REAL_DS_SHOTS=/path/to/screenshots \
 *   npx playwright test tests/office-editor-live-real.spec.ts --project=chromium
 *
 * What it proves: the user keeps typing while the assistant edits the same document; nothing the
 * user typed is lost; the assistant's change lands in the user's open editor without a reload; the
 * versions are the user's typing before the assistant, the assistant's changes, and the user's
 * session at the close.
 */
import { unzipSync, strFromU8 } from "fflate";
import type { Page } from "playwright/test";
import type { Db, ObjectId } from "mongodb";
import {
	test,
	expect,
	E2E_APP_BASE,
	E2E_APP_URL,
	stubCodeStatus,
	waitForHydration,
} from "./fixtures.ts";
import { NAME, seedWordConversation } from "./real-ds-seed.ts";

const SHOTS = process.env.E2E_REAL_DS_SHOTS ?? "test-results";
test.skip(
	!process.env.E2E_REAL_DS_URL || !process.env.E2E_REAL_COEDITOR_URL,
	"needs a real Euro-Office server and a co-editor service (E2E_REAL_DS_URL, E2E_REAL_COEDITOR_URL)"
);

const panel = (page: Page) => page.getByLabel("File panel", { exact: true });
const rowsOf = (db: Db, conversationId: ObjectId) =>
	db
		.collection("codeExecutionOutputs")
		.find({ conversationId, name: NAME })
		.sort({ version: 1, createdAt: 1 })
		.toArray();

async function textOfVersion(page: Page, conversationId: ObjectId, sha: string): Promise<string> {
	const res = await page.request.get(
		`${E2E_APP_URL}/conversation/${conversationId.toString()}/code-execution/output/${sha}`
	);
	expect(res.ok()).toBe(true);
	const files = unzipSync(new Uint8Array(await res.body()));
	return strFromU8(files["word/document.xml"]).replace(/<[^>]+>/g, "");
}

test("the user types while the assistant edits the same document: nothing is lost", async ({
	page,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	test.setTimeout(300_000);
	const conversationId = await seedWordConversation(db, seedConversation);
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: "call_live_edit",
				name: "doc_edit",
				arguments: JSON.stringify({
					file: NAME,
					operations: [{ op: "replace_text", find: "ten percent", replace: "eleven percent" }],
				}),
			},
		],
		content: ["Changed", " it", " live", "."],
		chunkDelayMs: 10,
		finishReason: "stop",
	});

	// The user opens the file in the editor and types.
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
	await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
	await page.keyboard.press("Control+End");
	await page.keyboard.type(" Typed before the assistant.", { delay: 40 });
	await page.waitForTimeout(1200);
	expect(await rowsOf(db, conversationId)).toHaveLength(1);

	// The assistant is asked, from another tab, while the user goes on typing.
	const chat = await page.context().newPage();
	await stubCodeStatus(chat);
	await chat.setViewportSize({ width: 1100, height: 800 });
	await chat.goto(`${E2E_APP_BASE}/conversation/${conversationId.toString()}`);
	await waitForHydration(chat);
	const lateText = "Typed while the assistant worked, a word at a time, losing none of them.";
	const words = lateText.split(" ");
	// A person types in bursts with pauses. The assistant's first write waits for a pause (the first
	// change of a co-editor makes the editor ignore the keyboard for about a second), then the typing goes on.
	const typing = (async () => {
		for (let i = 0; i < words.length; i += 3) {
			await page.keyboard.type(` ${words.slice(i, i + 3).join(" ")}`, { delay: 100 });
			await page.waitForTimeout(2500);
		}
	})();
	await chat.getByPlaceholder("Ask anything").fill("make the growth eleven percent");
	await chat.getByRole("button", { name: "Send message" }).click();
	await expect(chat.locator('[data-message-role="assistant"]').last()).toContainText(
		"Changed it live.",
		{ timeout: 120_000 }
	);
	await page.screenshot({ path: `${SHOTS}/m3-01-assistant-edited-while-typing.png` });
	await typing;
	await page.waitForTimeout(2500);
	await page.screenshot({ path: `${SHOTS}/m3-02-typing-finished.png` });
	await chat.screenshot({ path: `${SHOTS}/m3-03-chat-turn.png` });

	// The versions so far: the user's typing before the assistant, then the assistant's changes.
	await expect
		.poll(async () => (await rowsOf(db, conversationId)).length, { timeout: 60_000 })
		.toBe(3);
	let rows = await rowsOf(db, conversationId);
	expect(rows.map((r) => r.tool)).toEqual(["doc_create", "office_editor", "doc_edit"]);
	expect(String(rows[1].summary)).toContain("Before the assistant");
	const before = await textOfVersion(page, conversationId, rows[1].sha256);
	expect(before).toContain("Typed before the assistant.");
	expect(before).toContain("ten percent");
	expect(before).not.toContain("eleven percent");
	const assistant = await textOfVersion(page, conversationId, rows[2].sha256);
	expect(assistant).toContain("Typed before the assistant.");
	expect(assistant).toContain("eleven percent");
	expect(assistant).not.toContain("ten percent");
	// Its version belongs to the user's editing session, so the open editor was not reloaded onto it.
	expect(rows[2].editorSession).toBe(rows[1].editorSession);

	// The user closes the editor: their session is the last snapshot, holding both sides' words.
	await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
	await panel(page).getByTitle("Close panel (Esc)").click();
	await expect
		.poll(async () => (await rowsOf(db, conversationId)).length, { timeout: 120_000 })
		.toBe(4);
	rows = await rowsOf(db, conversationId);
	expect(rows.map((r) => r.tool)).toEqual([
		"doc_create",
		"office_editor",
		"doc_edit",
		"office_editor",
	]);
	const closed = await textOfVersion(page, conversationId, rows[3].sha256);
	expect(closed).toContain("eleven percent");
	expect(closed).toContain("Typed before the assistant.");
	// Every word the user typed while the assistant was editing is in the document.
	expect(closed).toContain(lateText);
	expect(closed).not.toContain("ten percent");
});
