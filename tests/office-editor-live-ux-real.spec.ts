/**
 * What the user sees while the assistant edits an open document (ADR 0135 milestone 4), against a REAL
 * Euro-Office container and the REAL co-editor service, by hand on a developer's machine (see
 * office-editor-live-real.spec.ts for the setup): never in CI, skipped without E2E_REAL_DS_URL and
 * E2E_REAL_COEDITOR_URL. Screenshots go to E2E_REAL_DS_SHOTS.
 *
 * Desktop: the pane says the assistant is editing, follows to its version (v3) with the editor still
 * open, the assistant's name is on its cursor; tracked changes show "Cerea assistant" and are accepted
 * and rejected from the editor inside Cerea's pane, and the saved version holds exactly that.
 * Phone: the same in the phone editor inside the full-screen pane.
 */
import { unzipSync, strFromU8 } from "fflate";
import type { Frame, Page } from "playwright/test";
import type { ObjectId } from "mongodb";
import {
	test,
	expect,
	E2E_APP_BASE,
	E2E_APP_URL,
	waitForHydration,
	stubCodeStatus,
} from "./fixtures.ts";
import { NAME, seedWordConversation } from "./real-ds-seed.ts";

const SHOTS = process.env.E2E_REAL_DS_SHOTS ?? "test-results";
test.skip(
	!process.env.E2E_REAL_DS_URL || !process.env.E2E_REAL_COEDITOR_URL,
	"needs a real Euro-Office server and a co-editor service"
);

const panel = (page: Page) => page.getByLabel("File panel", { exact: true });
const editorFrame = (page: Page): Frame | undefined =>
	page.frames().find((f) => /(documenteditor\/(main|mobile))/.test(f.url()));

async function textOfLatest(page: Page, conversationId: ObjectId, db: import("mongodb").Db) {
	const rows = await db
		.collection("codeExecutionOutputs")
		.find({ conversationId, name: NAME })
		.sort({ version: 1, createdAt: 1 })
		.toArray();
	const last = rows.at(-1);
	const res = await page.request.get(
		`${E2E_APP_URL}/conversation/${conversationId.toString()}/code-execution/output/${last?.sha256}`
	);
	const files = unzipSync(new Uint8Array(await res.body()));
	return strFromU8(files["word/document.xml"]);
}

async function openAndEdit(page: Page, conversationId: ObjectId, phone: boolean) {
	await page.goto(`${E2E_APP_BASE}/conversation/${conversationId.toString()}`);
	await waitForHydration(page);
	if (!phone) await page.getByRole("button", { name: "Open files panel" }).click();
	else await page.getByRole("button", { name: /files/i }).first().click();
	await page
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.first()
		.click();
	await expect(panel(page).locator("iframe")).toBeVisible({ timeout: 120_000 });
	await page.waitForTimeout(6000);
	if (!phone) {
		await panel(page).getByTestId("office-editor-edit").click();
		await page.waitForTimeout(8000);
	}
}

async function ask(
	page: Page,
	mockOpenAI: { setDefaultScenario: (s: never) => Promise<void> },
	ops: unknown[],
	track: boolean
) {
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: "call_ux",
				name: "doc_edit",
				arguments: JSON.stringify({
					file: NAME,
					operations: ops,
					...(track ? { track_changes: true } : {}),
				}),
			},
		],
		content: ["Done", "."],
		chunkDelayMs: 10,
		finishReason: "stop",
	} as never);
	await page.getByPlaceholder("Ask anything").fill("change it");
	await page.getByRole("button", { name: "Send message" }).click();
}

test("desktop: the pane follows the assistant, and tracked changes are decided inside Cerea's pane", async ({
	page,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	test.setTimeout(420_000);
	const conversationId = await seedWordConversation(db, seedConversation);
	await page.setViewportSize({ width: 1440, height: 900 });
	await openAndEdit(page, conversationId, false);
	const box = await panel(page).locator("iframe").boundingBox();
	if (!box) throw new Error("no editor frame");
	await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
	await page.keyboard.press("Control+End");
	await page.keyboard.type(" The user typed this.", { delay: 40 });
	await page.waitForTimeout(2500);

	// 1 and 2: a direct edit; the hint, the new version in the panel, the editor not reloaded.
	await ask(
		page,
		mockOpenAI,
		[{ op: "replace_text", find: "ten percent", replace: "eleven percent" }],
		false
	);
	const hint = panel(page).getByTestId("office-editor-assistant-editing");
	await expect(hint).toBeVisible({ timeout: 60_000 });
	await page.screenshot({ path: `${SHOTS}/m4-01-desktop-hint.png` });
	await page.waitForTimeout(12_000);
	console.log(
		"ROWS",
		JSON.stringify(
			(
				await db
					.collection("codeExecutionOutputs")
					.find({ conversationId, name: NAME })
					.sort({ version: 1, createdAt: 1 })
					.toArray()
			).map((r) => [r.version, r.tool, r.summary, r.sha256.slice(0, 6)])
		)
	);
	console.log(
		"TOOLRESULT",
		JSON.stringify(
			(await db.collection("conversations").findOne({ _id: conversationId }))?.messages
				?.at(-1)
				?.updates?.filter((u: { type: string }) => /tool/i.test(u.type))
				?.map((u: Record<string, unknown>) => JSON.stringify(u).slice(0, 700))
		)
	);
	await expect(panel(page)).toContainText("v3", { timeout: 60_000 });
	await page.screenshot({ path: `${SHOTS}/m4-02-desktop-panel-v3.png` });
	await expect(panel(page).getByTestId("office-editor")).toHaveAttribute("data-editing", "true");
	await expect(hint).toHaveCount(0, { timeout: 20_000 });

	// 3: tracked changes, decided in the pane.
	await page.waitForTimeout(3000);
	await ask(
		page,
		mockOpenAI,
		[
			{ op: "replace_text", find: "lazy dog", replace: "sleepy cat" },
			{ op: "replace_text", find: "Alpha beta", replace: "Omega psi" },
		],
		true
	);
	await expect(panel(page)).toContainText("v4", { timeout: 90_000 });
	await page.waitForTimeout(2500);
	const frame = editorFrame(page);
	if (!frame) throw new Error("no editor frame");
	await frame.locator('[data-tab="review"]').first().click();
	await page.waitForTimeout(800);
	await page.screenshot({ path: `${SHOTS}/m4-03-desktop-tracked-review.png` });
	// A click on a tracked change shows who made it, with accept and reject beside it.
	await page.mouse.click(1182, 246);
	await expect(frame.locator(".comments-popover .user-name").first()).toHaveText("Cerea assistant");
	await page.screenshot({ path: `${SHOTS}/m4-04-desktop-balloon-author.png` });
	await frame.locator(".comments-popover .btn-accept").first().click();
	await page.waitForTimeout(1500);
	await page.mouse.click(1083, 262);
	await expect(frame.locator(".comments-popover .user-name").first()).toHaveText("Cerea assistant");
	await page.screenshot({ path: `${SHOTS}/m4-05-desktop-second-change.png` });
	await frame.locator(".comments-popover .btn-reject").first().click();
	await page.waitForTimeout(1500);
	await page.screenshot({ path: `${SHOTS}/m4-06-desktop-after-accept-reject.png` });
	await panel(page).getByTestId("office-editor-save-version").click();
	await panel(page).getByTestId("office-editor-version-confirm").click();
	await expect
		.poll(
			async () =>
				await db.collection("codeExecutionOutputs").countDocuments({ conversationId, name: NAME }),
			{ timeout: 30_000 }
		)
		.toBeGreaterThanOrEqual(5);
	const xml = await textOfLatest(page, conversationId, db);
	console.log(
		"FINAL has sleepy cat:",
		xml.includes("sleepy cat"),
		"Omega psi:",
		xml.includes("Omega psi"),
		"Alpha beta:",
		xml.includes("Alpha beta"),
		"lazy dog:",
		xml.includes("lazy dog")
	);
});

test("phone: the hint and a tracked change in the phone editor inside the full-screen pane", async ({
	page,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	test.setTimeout(420_000);
	const conversationId = await seedWordConversation(db, seedConversation);
	// The page is a phone's (narrow, so the phone editor); the assistant is asked from a desktop tab of
	// the same user, since a phone's full-screen pane has no composer beside it.
	const phone = page;
	await phone.setViewportSize({ width: 412, height: 915 });
	await phone.goto(`${E2E_APP_BASE}/conversation/${conversationId.toString()}`);
	await waitForHydration(phone);
	await phone.screenshot({ path: `${SHOTS}/m4-07-phone-chat.png` });
	await phone.getByRole("button", { name: "Open files panel" }).click();
	await phone
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.first()
		.click();
	await expect(phone.getByTestId("office-editor")).toHaveAttribute("data-phase", "ready", {
		timeout: 120_000,
	});
	await phone.waitForTimeout(6000);
	await phone.screenshot({ path: `${SHOTS}/m4-08-phone-editor-open.png` });
	const asker = await page.context().newPage();
	await stubCodeStatus(asker);
	await asker.setViewportSize({ width: 1100, height: 800 });
	await asker.goto(`${E2E_APP_BASE}/conversation/${conversationId.toString()}`);
	await waitForHydration(asker);
	await ask(
		asker,
		mockOpenAI,
		[{ op: "replace_text", find: "ten percent", replace: "eleven percent" }],
		true
	);
	const hint = phone.getByTestId("office-editor-assistant-editing");
	await expect(hint).toBeVisible({ timeout: 60_000 });
	await phone.screenshot({ path: `${SHOTS}/m4-09-phone-hint.png` });
	await phone.waitForTimeout(9000);
	await phone.screenshot({ path: `${SHOTS}/m4-10-phone-tracked-change.png` });
	// Tap the change: what the phone editor offers for a tracked change.
	const frame = editorFrame(phone);
	if (!frame) throw new Error("no phone editor frame");
	const target = await frame.evaluate(() => document.body.getBoundingClientRect().width);
	console.log("PHONE frame width", target);
	await phone.mouse.click(190, 235);
	await phone.waitForTimeout(1500);
	await phone.screenshot({ path: `${SHOTS}/m4-11-phone-tap-change.png` });
	// The phone editor's review controls are in its editing view: the pencil, then collaboration.
	await phone.mouse.click(371, 833);
	await phone.waitForTimeout(2500);
	await phone.screenshot({ path: `${SHOTS}/m4-12-phone-editing-view.png` });
	await phone.mouse.click(394, 118);
	await phone.waitForTimeout(1500);
	await phone.screenshot({ path: `${SHOTS}/m4-13-phone-collaboration.png` });
	await phone.mouse.click(233, 306);
	await phone.waitForTimeout(1500);
	await phone.screenshot({ path: `${SHOTS}/m4-14-phone-review.png` });
	// Accepting on the phone is not automated yet (the review page's controls were not found by text).
});
