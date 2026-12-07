/**
 * The assistant editing a document the user has open (ADR 0135 milestones 3 and 4), in CI: the
 * mock Euro-Office server (tests/mock-document-server.ts) and the mock co-editor service
 * (tests/mock-coeditor.ts), with the scripted model. It runs the whole path: doc_edit finds the open
 * editor session, starts the participant (a configuration Cerea signed), reads the user's typing live,
 * applies the change in the open document, saves, and keeps the versions by the snapshot rules.
 *
 * The real thing (a real Euro-Office container, the real service with Chromium, a real keyboard) is
 * tests/office-editor-live-real.spec.ts, by hand on a developer's machine.
 */
import { unzipSync, strFromU8 } from "fflate";
import type { APIRequestContext, Page } from "playwright/test";
import type { Db, ObjectId } from "mongodb";
import { test, expect, E2E_APP_BASE, E2E_APP_URL, waitForHydration } from "./fixtures.ts";
import { MOCK_DOCUMENTS_PORT } from "./mock-documents.ts";
import { MOCK_DS_ORIGIN, type MockDsEvent } from "./mock-document-server.ts";
import { MOCK_COEDITOR_ORIGIN, type MockCoeditorEvent } from "./mock-coeditor.ts";
import { NAME, seedWordConversation } from "./real-ds-seed.ts";

const panel = (page: Page) => page.getByLabel("File panel", { exact: true });
const rowsOf = (db: Db, conversationId: ObjectId) =>
	db
		.collection("codeExecutionOutputs")
		.find({ conversationId, name: NAME })
		.sort({ version: 1, createdAt: 1 })
		.toArray();
const dsEvents = async (request: APIRequestContext): Promise<MockDsEvent[]> =>
	(await request.get(`${MOCK_DS_ORIGIN}/__control/events`)).json();
const coEvents = async (request: APIRequestContext): Promise<MockCoeditorEvent[]> =>
	(await request.get(`${MOCK_COEDITOR_ORIGIN}/__control/events`)).json();

async function textOfVersion(page: Page, conversationId: ObjectId, sha: string): Promise<string> {
	const res = await page.request.get(
		`${E2E_APP_URL}/conversation/${conversationId.toString()}/code-execution/output/${sha}`
	);
	expect(res.ok()).toBe(true);
	const files = unzipSync(new Uint8Array(await res.body()));
	return strFromU8(files["word/document.xml"]).replace(/<[^>]+>/g, "");
}

test.beforeEach(async ({ request }) => {
	await request.post(`${MOCK_DS_ORIGIN}/__control/reset`, { data: {} });
	await request.post(`${MOCK_COEDITOR_ORIGIN}/__control/reset`, { data: {} });
	await request.post(`http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/reset`, { data: {} });
});
test.afterAll(async ({ playwright }) => {
	// Leave both mocks down for whatever runs next.
	const request = await playwright.request.newContext();
	await request.post(`${MOCK_DS_ORIGIN}/__control/reset`, { data: {} });
	await request.post(`${MOCK_COEDITOR_ORIGIN}/__control/reset`, { data: {} });
	await request.dispose();
});

/** Both mocks on, and the app has noticed the editor server (it remembers "down" for a few seconds). */
async function servicesUp(page: Page, request: APIRequestContext, conversationId: ObjectId) {
	await request.post(`${MOCK_DS_ORIGIN}/__control/healthy`, { data: { value: true } });
	await request.post(`${MOCK_COEDITOR_ORIGIN}/__control/healthy`, { data: { value: true } });
	await expect
		.poll(
			async () =>
				(
					await page.request.post(
						`${E2E_APP_URL}/conversation/${conversationId.toString()}/euro-office`,
						{
							headers: { origin: E2E_APP_URL, "content-type": "application/json" },
							data: { name: NAME, sha256: "0".repeat(64), messageId: "x", mode: "view" },
						}
					)
				).status(),
			{ timeout: 30_000, intervals: [500, 1000] }
		)
		.not.toBe(503);
}

/** How many times the editor was opened before the assistant was asked (reading, then editing). */
let opensBefore = 0;

async function editWhileUserTypes(
	page: Page,
	request: APIRequestContext,
	db: Db,
	seedConversation: Parameters<typeof seedWordConversation>[1],
	mockOpenAI: {
		setDefaultScenario: (s: Record<string, unknown>) => Promise<void>;
	},
	options: { track?: boolean } = {}
) {
	const conversationId = await seedWordConversation(db, seedConversation);
	await servicesUp(page, request, conversationId);
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: "call_live_edit",
				name: "doc_edit",
				arguments: JSON.stringify({
					file: NAME,
					operations: [{ op: "replace_text", find: "ten percent", replace: "eleven percent" }],
					...(options.track ? { track_changes: true } : {}),
				}),
			},
		],
		content: ["Changed", " it", " live", "."],
		chunkDelayMs: 10,
		finishReason: "stop",
	});

	// The user opens the file, switches to editing, and types (not saved as a version).
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(`${E2E_APP_BASE}/conversation/${conversationId.toString()}`);
	await waitForHydration(page);
	await page.getByRole("button", { name: "Open files panel" }).click();
	await page
		.getByLabel("Files panel", { exact: true })
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.click();
	await expect(panel(page).getByTestId("stub-editor")).toHaveAttribute("data-ready", "true", {
		timeout: 30_000,
	});
	await panel(page).getByTestId("office-editor-edit").click();
	await expect(panel(page).getByTestId("stub-editor")).toHaveAttribute("data-mode", "edit", {
		timeout: 30_000,
	});
	await expect(panel(page).getByTestId("stub-editor")).toHaveAttribute("data-ready", "true", {
		timeout: 30_000,
	});
	await page.evaluate(() =>
		(window as unknown as { __stubEditor: { type(t: string): Promise<void> } }).__stubEditor.type(
			"Revenue grew by ten percent."
		)
	);
	opensBefore = (await dsEvents(request)).filter((e) => e.kind === "open").length;

	// The assistant is asked from the chat beside the panel, while the editor stays open.
	await page.getByPlaceholder("Ask anything").fill("make the growth eleven percent");
	await page.getByRole("button", { name: "Send message" }).click();
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
		"Changed it live.",
		{ timeout: 60_000 }
	);
	return { conversationId };
}

test("the assistant edits the open document live: the user's typing is read, versions follow the snapshot rules, and the pane follows without reloading the editor", async ({
	page,
	request,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	const { conversationId } = await editWhileUserTypes(
		page,
		request,
		db,
		seedConversation,
		mockOpenAI
	);

	// The participant joined with a configuration Cerea signed, as the assistant, and made one change.
	const joined = (await coEvents(request)).find((e) => e.kind === "join");
	expect(joined).toMatchObject({ signedOk: true, userName: "Cerea assistant" });
	expect(String(joined?.userId)).toMatch(/^cerea-assistant:/);
	expect((await coEvents(request)).filter((e) => e.kind === "ops")).toHaveLength(1);
	expect((await dsEvents(request)).find((e) => e.kind === "live-replace")).toMatchObject({
		tracked: false,
	});

	// Versions: the original, the user's typing before the assistant, the assistant's.
	await expect.poll(async () => (await rowsOf(db, conversationId)).length).toBe(3);
	const rows = await rowsOf(db, conversationId);
	expect(rows.map((r) => r.tool)).toEqual(["doc_create", "office_editor", "doc_edit"]);
	expect(String(rows[1].summary)).toContain("Before the assistant");
	const before = await textOfVersion(page, conversationId, rows[1].sha256);
	expect(before).toContain("ten percent");
	expect(before).not.toContain("eleven percent");
	const assistant = await textOfVersion(page, conversationId, rows[2].sha256);
	expect(assistant).toContain("eleven percent");
	expect(assistant).not.toContain("ten percent");
	// Its version belongs to the user's editing session, so the open editor is not reloaded onto it.
	expect(rows[2].editorSession).toBe(rows[1].editorSession);

	// The pane follows to the assistant's version (v3: the user's own typing before it is v2) with the
	// editor still open, never reloaded.
	await expect(panel(page)).toContainText("v3", { timeout: 30_000 });
	await expect(panel(page).getByTestId("office-editor")).toHaveAttribute("data-editing", "true");
	expect((await dsEvents(request)).filter((e) => e.kind === "open")).toHaveLength(opensBefore);
	await expect(panel(page).getByTestId("office-editor-assistant-editing")).toHaveCount(0, {
		timeout: 15_000,
	});

	// The user types on, then closes the editor: their session is the last snapshot, with the assistant's
	// words in it (a close with nothing new since the assistant's version adds none).
	await page.evaluate(() =>
		(window as unknown as { __stubEditor: { type(t: string): Promise<void> } }).__stubEditor.type(
			" Typed after the assistant."
		)
	);
	await panel(page).getByTitle("Close panel (Esc)").click();
	await expect
		.poll(async () => (await rowsOf(db, conversationId)).length, { timeout: 30_000 })
		.toBe(4);
	const closed = (await rowsOf(db, conversationId))[3];
	expect(closed.tool).toBe("office_editor");
	const closedText = await textOfVersion(page, conversationId, closed.sha256);
	expect(closedText).toContain("eleven percent");
	expect(closedText).toContain("Typed after the assistant.");
});

test("the pane says the assistant is editing while it writes into the open document", async ({
	page,
	request,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	// Seen from the panel's own tab: the hint comes with the status poll while the live edit runs and
	// stays a few seconds past its end.
	const seeded = editWhileUserTypes(page, request, db, seedConversation, mockOpenAI);
	await expect(panel(page).getByTestId("office-editor-assistant-editing")).toBeVisible({
		timeout: 90_000,
	});
	await expect(panel(page).getByTestId("office-editor-assistant-editing")).toContainText(
		"Cerea assistant is editing"
	);
	await seeded;
	await expect(panel(page).getByTestId("office-editor-assistant-editing")).toHaveCount(0, {
		timeout: 15_000,
	});
});

test("tracked changes only when asked: the participant is told to track", async ({
	page,
	request,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	await editWhileUserTypes(page, request, db, seedConversation, mockOpenAI, { track: true });
	expect((await dsEvents(request)).find((e) => e.kind === "live-replace")).toMatchObject({
		tracked: true,
	});
});
