/**
 * The Office editor end to end against a mock editor server (tests/mock-document-server.ts): it
 * signs, fetches, reports and answers the Command Service the way a Euro-Office server does, so the
 * whole page and server flow runs with no 4 GB image. The real server was run separately (the PR
 * says how).
 *
 * The app is configured for the mock in every e2e run, and the mock starts unhealthy so the other
 * specs keep their previews; each test here turns it on.
 */
import { createHash } from "node:crypto";
import { GridFSBucket, ObjectId, type Db } from "mongodb";
import type { APIRequestContext, Page } from "playwright/test";
import {
	test,
	expect,
	E2E_APP_BASE,
	E2E_APP_URL,
	waitForHydration,
	type SeedConversationInput,
} from "./fixtures.ts";
import { MOCK_DOCUMENTS_PORT, MOCK_EDITED_DOCX } from "./mock-documents.ts";
import { MOCK_DS_ORIGIN, docxWith, type MockDsEvent } from "./mock-document-server.ts";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const NAME = "hello.docx";

async function seedDeliverable(db: Db, conversationId: ObjectId, bytes: Buffer) {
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
	return { name: NAME, size: bytes.byteLength, sha256 };
}

const finalAnswer = (text: string) => ({ type: "finalAnswer", text, interrupted: false });

interface Seeded {
	conversationId: string;
	messageId: string;
	sha256: string;
	bytes: Buffer;
}

async function seedChat(
	db: Db,
	seedConversation: (input?: SeedConversationInput) => Promise<ObjectId>
): Promise<Seeded> {
	await db.collection("codeExecutionOutputs").deleteMany({});
	await db.collection("codeRunFiles").deleteMany({});
	const conversationId = await seedConversation({
		title: "Quarterly report",
		messages: [
			{ from: "system", content: "" },
			{ from: "user", content: "make me a Word file" },
			{ from: "assistant", content: "Here is your file." },
		],
	});
	const bytes = docxWith("the original text");
	const file = await seedDeliverable(db, conversationId, bytes);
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
						files: [file],
					},
					finalAnswer("Here is your file."),
				],
			},
		}
	);
	const conversation = await db.collection("conversations").findOne({ _id: conversationId });
	const messageId = (conversation?.messages as Array<{ id: string; from: string }>).find(
		(m) => m.from === "assistant"
	)?.id;
	if (!messageId) throw new Error("no assistant message");
	return { conversationId: conversationId.toString(), messageId, sha256: file.sha256, bytes };
}

async function control(request: APIRequestContext, path: string, data: unknown = {}) {
	await request.post(`${MOCK_DS_ORIGIN}/__control/${path}`, { data });
}
const events = async (request: APIRequestContext): Promise<MockDsEvent[]> =>
	(await request.get(`${MOCK_DS_ORIGIN}/__control/events`)).json();

/** Turn the mock server on and wait until the app has noticed (it remembers "down" for a few seconds). */
async function serverUp(page: Page, request: APIRequestContext, seeded: Seeded, up = true) {
	await control(request, "healthy", { value: up });
	await expect
		.poll(
			async () => {
				const res = await page.request.post(
					`${E2E_APP_URL}/conversation/${seeded.conversationId}/euro-office`,
					{
						headers: { origin: E2E_APP_URL, "content-type": "application/json" },
						data: {
							name: NAME,
							sha256: seeded.sha256,
							messageId: seeded.messageId,
							mode: "edit",
						},
					}
				);
				return res.status();
			},
			// The app remembers "up" for 30 s (health.ts), so noticing the server went down can take that
			// long after the last check: wait longer than the memory, never exactly as long.
			{ timeout: up ? 30_000 : 50_000, intervals: [500, 1000] }
		)
		.toBe(up ? 200 : 503);
}

async function openFile(page: Page, seeded: Seeded, italian = false) {
	await page.goto(`${E2E_APP_BASE}/conversation/${seeded.conversationId}`);
	if (italian) {
		// The helpers below ask in English; the Italian page has its own names.
		await page.waitForLoadState("load");
		await page.waitForTimeout(2000);
		await page.getByRole("button", { name: "Apri il pannello In questa chat" }).click();
		await page
			.getByLabel("In questa chat", { exact: true })
			.getByRole("button", { name: `Apri ${NAME} nel pannello` })
			.click();
		return;
	}
	await waitForHydration(page);
	await page.getByRole("button", { name: "Open the In this chat panel" }).click();
	await page
		.getByLabel("In this chat", { exact: true })
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.click();
}

/** A desktop opens for reading; the Edit button reopens the same version for editing. */
async function startEditing(page: Page, italian = false) {
	await panel(page, italian).getByTestId("office-editor-edit").click();
	const editor = panel(page, italian).getByTestId("stub-editor");
	await expect(editor).toHaveAttribute("data-mode", "edit", { timeout: 30_000 });
	await expect(editor).toHaveAttribute("data-ready", "true", { timeout: 30_000 });
}

const panel = (page: Page, italian = false) =>
	page.getByLabel(italian ? "Pannello del file" : "File panel", { exact: true });
const rowsOf = (db: Db, seeded: Seeded) =>
	db
		.collection("codeExecutionOutputs")
		.find({ conversationId: new ObjectId(seeded.conversationId), name: NAME })
		.sort({ version: 1 })
		.toArray();

test.beforeEach(async ({ request }) => {
	await control(request, "reset");
});
test.afterAll(async ({ playwright }) => {
	// Leave the mock down for whatever runs next.
	const request = await playwright.request.newContext();
	await control(request, "reset");
	await request.dispose();
});

test("a Word file opens in the editor, signed and fetched by the server, and closing it makes one version", async ({
	page,
	request,
	db,
	seedConversation,
}) => {
	const seeded = await seedChat(db, seedConversation);
	await serverUp(page, request, seeded);
	await openFile(page, seeded);

	const editor = panel(page).getByTestId("stub-editor");
	await expect(editor).toHaveAttribute("data-ready", "true", { timeout: 30_000 });
	await expect(editor).toHaveAttribute("data-type", "desktop");
	// A desktop reads first: nothing can be typed until the Edit button is pressed.
	await expect(editor).toHaveAttribute("data-mode", "view");
	await expect(editor).toHaveAttribute("data-lang", "en");
	const reading = (await events(request)).find((e) => e.kind === "open");
	expect(reading).toMatchObject({ signedOk: true, edit: false, mode: "view", type: "desktop" });
	await startEditing(page);

	// What the server saw: a configuration signed with the shared secret, and the exact stored bytes.
	const open = (await events(request)).filter((e) => e.kind === "open").at(-1);
	expect(open).toMatchObject({ signedOk: true, edit: true, type: "desktop", fileStatus: 200 });
	expect(Buffer.from(String(open?.fileBytes), "base64").equals(seeded.bytes)).toBe(true);
	expect(String(open?.callbackUrl)).toContain("/euro-office/callback/");
	// Switching from reading to editing is not a change: no version yet.
	expect(await rowsOf(db, seeded)).toHaveLength(1);

	await page.evaluate(() =>
		(window as unknown as { __stubEditor: { type(t: string): Promise<void> } }).__stubEditor.type(
			"words typed by the user"
		)
	);
	await panel(page).getByTitle("Close panel (Esc)").click();

	// The server reports the close; Cerea keeps it as the next version, said to be the editor's.
	await expect.poll(async () => (await rowsOf(db, seeded)).length, { timeout: 30_000 }).toBe(2);
	const [first, second] = await rowsOf(db, seeded);
	expect(first.sha256).toBe(seeded.sha256);
	expect(second).toMatchObject({
		tool: "office_editor",
		derivedFromSha256: seeded.sha256,
		basedOnVersion: 1,
		summary: "Edited in the Office editor",
	});
	// The reading session closed without changes (status 4) before this one (status 2).
	const callback = (await events(request)).find((e) => e.kind === "callback" && e.status === 2);
	expect(callback).toMatchObject({ status: 2, httpStatus: 200, answer: { error: 0 } });
});

test("Save then close, with nothing typed between, is one version", async ({
	page,
	request,
	db,
	seedConversation,
}) => {
	const seeded = await seedChat(db, seedConversation);
	await serverUp(page, request, seeded);
	await openFile(page, seeded);
	await expect(panel(page).getByTestId("stub-editor")).toHaveAttribute("data-ready", "true", {
		timeout: 30_000,
	});
	await startEditing(page);
	await page.evaluate(async () => {
		const editor = (
			window as unknown as {
				__stubEditor: { type(t: string): Promise<void>; save(): Promise<unknown> };
			}
		).__stubEditor;
		await editor.type("a sentence");
		await editor.save();
		await editor.save();
	});
	await expect.poll(async () => (await rowsOf(db, seeded)).length, { timeout: 30_000 }).toBe(2);
	await panel(page).getByTitle("Close panel (Esc)").click();
	// The reading session closed without changes (status 4) when editing started, 200 ms after the
	// editing session opened, so its report lands anywhere between the Saves and the close: it is
	// not part of what this test counts. The editing session reports two Saves and a close.
	const editingCallbacks = async () =>
		(await events(request)).filter((e) => e.kind === "callback" && e.status !== 4);
	await expect.poll(async () => (await editingCallbacks()).length, { timeout: 30_000 }).toBe(3);
	// Two Saves and a close carried the same content: still one version beyond the original.
	expect(await rowsOf(db, seeded)).toHaveLength(2);
	const answers = (await editingCallbacks()).map((e) => (e.answer as { error: number }).error);
	expect(answers).toEqual([0, 0, 0]);
});

test("Save a version keeps what is typed as one named version, and closing afterwards adds none", async ({
	page,
	request,
	db,
	seedConversation,
}) => {
	const seeded = await seedChat(db, seedConversation);
	await serverUp(page, request, seeded);
	await openFile(page, seeded);
	await expect(panel(page).getByTestId("stub-editor")).toHaveAttribute("data-ready", "true", {
		timeout: 30_000,
	});
	await startEditing(page);
	await page.evaluate(() =>
		(window as unknown as { __stubEditor: { type(t: string): Promise<void> } }).__stubEditor.type(
			"worth keeping"
		)
	);
	await panel(page).getByTestId("office-editor-save-version").click();
	await panel(page).getByTestId("office-editor-version-name").fill("Before the budget");
	await panel(page).getByTestId("office-editor-version-confirm").click();
	await expect.poll(async () => (await rowsOf(db, seeded)).length, { timeout: 30_000 }).toBe(2);
	const [, saved] = await rowsOf(db, seeded);
	expect(JSON.stringify(saved)).toContain("Before the budget");
	// The close carries the same content: no second version.
	await panel(page).getByTitle("Close panel (Esc)").click();
	await expect
		.poll(async () => (await events(request)).filter((e) => e.kind === "callback").length, {
			timeout: 30_000,
		})
		.toBeGreaterThanOrEqual(2);
	expect(await rowsOf(db, seeded)).toHaveLength(2);
});

test("a phone gets the phone editor", async ({ page, request, db, seedConversation }) => {
	const seeded = await seedChat(db, seedConversation);
	await page.setViewportSize({ width: 393, height: 851 });
	await serverUp(page, request, seeded);
	await page.goto(`${E2E_APP_BASE}/conversation/${seeded.conversationId}`);
	await waitForHydration(page);
	await page.getByRole("button", { name: "Open the In this chat panel" }).click();
	await page
		.getByLabel("In this chat", { exact: true })
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.click();
	await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-type", "mobile", {
		timeout: 30_000,
	});
	// The phone editor has its own reading view and edit button: no bar of ours, asked to edit.
	await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-mode", "edit");
	await expect(page.getByTestId("office-editor-bar")).toHaveCount(0);
});

/** A reply that goes on for a few seconds after the tool call, so the lock can be looked at. */
const slowEdit = {
	toolCalls: [
		{
			id: "call_edit",
			name: "doc_edit",
			arguments: JSON.stringify({
				file: NAME,
				operations: [{ op: "replace_text", find: "Acme", replace: "Beta" }],
			}),
		},
	],
	content: ["Done", " with", " the", " edit", " just", " now", " and", " nothing", " else", "."],
	chunkDelayMs: 700,
	finishReason: "stop" as const,
};

test("the user and the assistant take turns: the editor goes to reading with a note while the assistant works, then reopens on its result", async ({
	page,
	request,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	test.setTimeout(180_000);
	const seeded = await seedChat(db, seedConversation);
	await request.post(`http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/reset`, { data: {} });
	await serverUp(page, request, seeded);
	await openFile(page, seeded);
	await expect(panel(page).getByTestId("stub-editor")).toHaveAttribute("data-ready", "true", {
		timeout: 30_000,
	});
	await startEditing(page);
	// Typed, not saved: only the editor has it.
	await page.evaluate(() =>
		(window as unknown as { __stubEditor: { type(t: string): Promise<void> } }).__stubEditor.type(
			"typed and not saved"
		)
	);

	await control(request, "close-grace", { ms: 12_000 });
	await mockOpenAI.setDefaultScenario(slowEdit);
	await page.getByPlaceholder("Ask anything").fill("change Acme to Beta in hello.docx");
	await page.getByRole("button", { name: "Send message" }).click();

	// The assistant took the file: the editor is in reading and says why; the Edit button waits.
	const note = panel(page).getByTestId("office-editor-assistant-working");
	await expect(note).toBeVisible({ timeout: 60_000 });
	await expect(note).toContainText("Cerea assistant is working on this file");
	await expect(panel(page).getByTestId("stub-editor")).toHaveAttribute("data-mode", "view", {
		timeout: 30_000,
	});
	await expect(panel(page).getByTestId("office-editor-edit")).toBeDisabled();

	// The unsent tail of continuous typing reaches the server only after the assistant has the file
	// (the lock is armed): add some to the old editor's document, which the server reports when it closes.
	const liveOf = () =>
		db
			.collection("liveDocuments")
			.findOne({ conversationId: new ObjectId(seeded.conversationId), name: NAME });
	await expect.poll(async () => (await liveOf())?.turnLock?.sha, { timeout: 60_000 }).toBeTruthy();
	const lockedKey = (await liveOf())?.lockedKeys?.[0];
	await request.post(`${MOCK_DS_ORIGIN}/__editor/type`, {
		data: { key: lockedKey, text: " and a last unsent tail" },
	});

	// The turn ends: the note goes, and the editor is open for editing on the assistant's version.
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
		"nothing else.",
		{
			timeout: 60_000,
		}
	);
	await expect(note).toHaveCount(0, { timeout: 30_000 });
	await expect(panel(page).getByTestId("stub-editor")).toHaveAttribute("data-mode", "edit", {
		timeout: 30_000,
	});
	await expect(panel(page).getByTestId("office-editor-edit")).toHaveCount(0);

	// The editor was asked, signed and without a cookie, to save what it held before the lock...
	const all = await events(request);
	expect(all.find((e) => e.kind === "command" && e.c === "forcesave")).toMatchObject({
		c: "forcesave",
		verified: true,
		cookie: null,
	});
	// ...it reopened in reading (and showed the assistant's version there once it was written), then
	// for editing again on that version.
	const openEvents = async () => (await events(request)).filter((e) => e.kind === "open");
	// The server hears of the last open a moment after the page shows it.
	await expect
		.poll(async () => (await openEvents()).at(-1)?.mode, { timeout: 30_000 })
		.toBe("edit");
	const opens = await openEvents();
	expect(opens.map((e) => e.mode).slice(0, 3)).toEqual(["view", "edit", "view"]);
	expect(Buffer.from(String(opens.at(-1)?.fileBytes), "base64").equals(MOCK_EDITED_DOCX)).toBe(
		true
	);

	// One version for the turn, and the user's words kept before it, as a version of their own.
	// The tail arrives when the old editor's document closes: a side version, listed after the
	// assistant's, which stays the current version and the working copy.
	await expect
		.poll(async () => (await rowsOf(db, seeded)).map((r) => r.tool), { timeout: 60_000 })
		.toEqual(["doc_create", "office_editor", "doc_edit", "office_editor"]);
	const rows = await rowsOf(db, seeded);
	expect(rows[1].summary).toBe("Before the assistant's changes");
	expect(rows[3]).toMatchObject({ sideVersion: true, snapshotLabel: "Your unsaved typing, kept" });
	await expect(panel(page).getByTestId("office-editor-typing-kept")).toBeVisible({
		timeout: 30_000,
	});
	const liveAfter = await db
		.collection("liveDocuments")
		.findOne({ conversationId: new ObjectId(seeded.conversationId), name: NAME });
	expect(liveAfter?.workingSha).toBe(rows[2].sha256);
	// The assistant's next round was told plainly what the user did.
	const requests = await mockOpenAI.requests();
	expect(
		requests.some(
			(r) =>
				r.path === "/v1/chat/completions" &&
				JSON.stringify(r.body).includes(
					"The user has edited this document in the Office editor since its last saved version"
				)
		)
	).toBe(true);
	// The lock is gone for good.
	const live = await db
		.collection("liveDocuments")
		.findOne({ conversationId: new ObjectId(seeded.conversationId), name: NAME });
	expect(live?.turnLock).toBeUndefined();
});

test("a phone's editor goes to its reading view while the assistant works, and is the user's again after", async ({
	page,
	request,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	test.setTimeout(180_000);
	const seeded = await seedChat(db, seedConversation);
	await request.post(`http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/reset`, { data: {} });
	await page.setViewportSize({ width: 393, height: 851 });
	await serverUp(page, request, seeded);
	await page.goto(`${E2E_APP_BASE}/conversation/${seeded.conversationId}`);
	await waitForHydration(page);
	// Ask first; the reply starts late, so the file can be opened before the assistant reaches for it.
	await mockOpenAI.setDefaultScenario({ ...slowEdit, initialDelayMs: 9000 });
	await page.getByPlaceholder("Ask anything").fill("change Acme to Beta in hello.docx");
	await page.getByRole("button", { name: "Send message" }).click();
	await page.getByRole("button", { name: "Open the In this chat panel" }).click();
	await page
		.getByLabel("In this chat", { exact: true })
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.click();
	const editor = page.getByTestId("stub-editor");
	await expect(editor).toHaveAttribute("data-type", "mobile", { timeout: 30_000 });
	await expect(editor).toHaveAttribute("data-mode", "edit");
	await expect(editor).toHaveAttribute("data-ready", "true", { timeout: 30_000 });
	await page.evaluate(() =>
		(window as unknown as { __stubEditor: { type(t: string): Promise<void> } }).__stubEditor.type(
			"typed on the phone"
		)
	);

	// The assistant reaches for the file: the phone's editor is reopened in its reading view, with the note.
	const note = page.getByTestId("office-editor-assistant-working");
	await expect(note).toBeVisible({ timeout: 90_000 });
	await expect(editor).toHaveAttribute("data-mode", "view", { timeout: 30_000 });
	// The turn ends: the pane stays open on a phone too, and the editor is the user's again in place,
	// on the assistant's version, with no note.
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
		"nothing else.",
		{ timeout: 90_000 }
	);
	await expect
		.poll(
			async () =>
				(
					await db
						.collection("liveDocuments")
						.findOne({ conversationId: new ObjectId(seeded.conversationId), name: NAME })
				)?.turnLock,
			{ timeout: 30_000 }
		)
		.toBeUndefined();
	await expect(editor).toHaveAttribute("data-mode", "edit", { timeout: 30_000 });
	await expect(note).toHaveCount(0);
	// The stub sets data-mode when the editor is created, before its open reaches the mock server:
	// wait for the server to have recorded the reopen (and for the editor to be ready) before reading.
	await expect(editor).toHaveAttribute("data-ready", "true", { timeout: 30_000 });
	const opensOf = async () => (await events(request)).filter((e) => e.kind === "open");
	await expect
		.poll(async () => (await opensOf()).at(-1), { timeout: 30_000 })
		.toMatchObject({ mode: "edit", type: "mobile" });
	const opens = await opensOf();
	expect(opens[0]).toMatchObject({ mode: "edit", type: "mobile" });
	expect(opens.some((e) => e.mode === "view" && e.type === "mobile")).toBe(true);
	await expect
		.poll(async () => (await rowsOf(db, seeded)).map((r) => r.tool), { timeout: 30_000 })
		.toEqual(["doc_create", "office_editor", "doc_edit"]);
});

test("with nothing typed, the editor follows the assistant's edit by itself", async ({
	page,
	request,
	db,
	seedConversation,
	mockOpenAI,
}) => {
	const seeded = await seedChat(db, seedConversation);
	await request.post(`http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/reset`, { data: {} });
	await serverUp(page, request, seeded);
	await openFile(page, seeded);
	await expect(panel(page).getByTestId("stub-editor")).toHaveAttribute("data-ready", "true", {
		timeout: 30_000,
	});

	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: "call_edit",
				name: "doc_edit",
				arguments: JSON.stringify({
					file: NAME,
					operations: [{ op: "replace_text", find: "Acme", replace: "Beta" }],
				}),
			},
		],
		content: ["Done", "."],
		chunkDelayMs: 10,
		finishReason: "stop",
	});
	await page.getByPlaceholder("Ask anything").fill("change Acme to Beta in hello.docx");
	await page.getByRole("button", { name: "Send message" }).click();
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText("Done.", {
		timeout: 60_000,
	});

	// Nothing was typed, so the editor had nothing to save, and it reopened on the assistant's version.
	await expect
		.poll(async () => (await events(request)).filter((e) => e.kind === "open").length, {
			timeout: 30_000,
		})
		.toBe(2);
	const opens = (await events(request)).filter((e) => e.kind === "open");
	// Reading, so the editor follows the assistant's version as a reader.
	expect(opens[1]).toMatchObject({ signedOk: true, edit: false, mode: "view" });
	expect(opens[1].key).not.toBe(opens[0].key);
	expect(Buffer.from(String(opens[1].fileBytes), "base64").equals(MOCK_EDITED_DOCX)).toBe(true);
});

test("an editor server that is down leaves the file as a preview", async ({
	page,
	request,
	db,
	seedConversation,
}) => {
	const seeded = await seedChat(db, seedConversation);
	await serverUp(page, request, seeded, false);
	await openFile(page, seeded);
	await expect(panel(page).getByTestId("file-artifact-view")).toBeVisible({ timeout: 30_000 });
	await expect(page.getByTestId("stub-editor")).toHaveCount(0);
	await expect(page.getByTestId("office-editor")).toHaveCount(0);
});

test("switching to editing and back to reading, with nothing typed, makes no version", async ({
	page,
	request,
	db,
	seedConversation,
}) => {
	const seeded = await seedChat(db, seedConversation);
	await serverUp(page, request, seeded);
	await openFile(page, seeded);
	await expect(panel(page).getByTestId("stub-editor")).toHaveAttribute("data-ready", "true", {
		timeout: 30_000,
	});
	await startEditing(page);
	await panel(page).getByTestId("office-editor-read").click();
	await expect(panel(page).getByTestId("stub-editor")).toHaveAttribute("data-mode", "view", {
		timeout: 30_000,
	});
	await panel(page).getByTitle("Close panel (Esc)").click();
	// The sessions closed without changes: the server reports "nothing to save", Cerea keeps nothing.
	await expect
		.poll(async () => (await events(request)).filter((e) => e.kind === "callback").length, {
			timeout: 30_000,
		})
		.toBeGreaterThan(0);
	expect(await rowsOf(db, seeded)).toHaveLength(1);
});

test("a desktop offers Full and Text view only, opens for reading, and Edit works", async ({
	page,
	request,
	db,
	seedConversation,
}) => {
	const seeded = await seedChat(db, seedConversation);
	await page.setViewportSize({ width: 1440, height: 900 });
	await serverUp(page, request, seeded);
	await openFile(page, seeded);
	const editor = panel(page).getByTestId("stub-editor");
	// Opens in reading view, with no "open for reading first" setting.
	await expect(editor).toHaveAttribute("data-mode", "view", { timeout: 30_000 });
	await expect(panel(page).getByTestId("office-editor-reading-first")).toHaveCount(0);
	const options = panel(page).locator('[data-testid^="office-editor-layout-"]');
	await expect(options).toHaveCount(2);
	await expect(panel(page).getByTestId("office-editor-layout-full")).toHaveAttribute(
		"aria-pressed",
		"true"
	);
	await expect(panel(page).getByTestId("office-editor-layout-text")).toBeVisible();
	// Edit opens the same version for editing, in the compact toolbar that Full means.
	await startEditing(page);
	await expect(options).toHaveCount(2);
	const last = (await events(request)).filter((e) => e.kind === "open").at(-1);
	expect(last).toMatchObject({ mode: "edit", layout: "compact" });
	// A reload opens for reading again, never straight into editing.
	await page.reload();
	await waitForHydration(page);
	await page.getByRole("button", { name: "Open the In this chat panel" }).click();
	await page
		.getByLabel("In this chat", { exact: true })
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.click();
	await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-mode", "view", {
		timeout: 30_000,
	});
});

test("the text view opens the reflowed phone editor in the desktop pane, and is remembered", async ({
	page,
	request,
	db,
	seedConversation,
}) => {
	const seeded = await seedChat(db, seedConversation);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.emulateMedia({ colorScheme: "light" });
	await serverUp(page, request, seeded);
	await openFile(page, seeded);
	const editor = panel(page).getByTestId("stub-editor");
	await expect(editor).toHaveAttribute("data-type", "desktop", { timeout: 30_000 });
	// Offered beside Full, also while reading.
	await expect(panel(page).getByTestId("office-editor-layout-full")).toBeVisible();
	await panel(page).getByTestId("office-editor-layout-text").click();
	await expect(editor).toHaveAttribute("data-type", "mobile", { timeout: 30_000 });
	// The reflowed view has its own pencil: no Edit button of ours.
	await expect(panel(page).getByTestId("office-editor-edit")).toHaveCount(0);
	await expect(panel(page).getByTestId("office-editor-layout-text")).toHaveAttribute(
		"aria-pressed",
		"true"
	);
	// A reload: the pane opens straight into the text view.
	await page.reload();
	await waitForHydration(page);
	await page.getByRole("button", { name: "Open the In this chat panel" }).click();
	await page
		.getByLabel("In this chat", { exact: true })
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.click();
	await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-type", "mobile", {
		timeout: 30_000,
	});
	// Back to Full: the desktop editor again.
	await panel(page).getByTestId("office-editor-layout-full").click();
	await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-type", "desktop", {
		timeout: 30_000,
	});
});

test("the text view's own desktop mode button leaves a way back: the switch says Full, Text view returns", async ({
	page,
	request,
	db,
	seedConversation,
}) => {
	const seeded = await seedChat(db, seedConversation);
	await page.setViewportSize({ width: 1440, height: 900 });
	await serverUp(page, request, seeded);
	await openFile(page, seeded);
	const editor = panel(page).getByTestId("stub-editor");
	await expect(editor).toHaveAttribute("data-type", "desktop", { timeout: 30_000 });
	await panel(page).getByTestId("office-editor-layout-text").click();
	await expect(editor).toHaveAttribute("data-type", "mobile", { timeout: 30_000 });
	const loads = () => page.evaluate(() => performance.getEntriesByType("navigation").length);
	const before = await loads();
	// The editor's own "desktop mode": the page does not reload and the switch tells the truth.
	await page.evaluate(() =>
		(
			window as unknown as { __stubEditor: { switchToDesktop: () => void } }
		).__stubEditor.switchToDesktop()
	);
	await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-type", "desktop", {
		timeout: 30_000,
	});
	await expect(panel(page).getByTestId("office-editor-layout-full")).toHaveAttribute(
		"aria-pressed",
		"true"
	);
	expect(await page.evaluate(() => localStorage.getItem("asc-force-editor-type"))).toBeNull();
	expect(await loads()).toBe(before);
	// Back to the reflowed view in one click.
	await panel(page).getByTestId("office-editor-layout-text").click();
	await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-type", "mobile", {
		timeout: 30_000,
	});
	// Clicking the view that is on show reopens it.
	const opens = async () => (await events(request)).filter((e) => e.kind === "open").length;
	const n = await opens();
	await panel(page).getByTestId("office-editor-layout-text").click();
	await expect.poll(opens, { timeout: 30_000 }).toBeGreaterThan(n);
	await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-type", "mobile");
});

for (const [locale, tag] of [
	["en-US", "en"],
	["it-IT", "it"],
] as const) {
	test.describe(`the Full / Text view switch keeps its place (${tag})`, () => {
		test.use({ locale });
		test(`right-aligned in reading, editing and Text view (${tag})`, async ({
			page,
			request,
			db,
			seedConversation,
		}) => {
			const seeded = await seedChat(db, seedConversation);
			await page.setViewportSize({ width: 1440, height: 900 });
			await serverUp(page, request, seeded);
			await openFile(page, seeded, tag === "it");
			const bar = panel(page, tag === "it").getByTestId("office-editor-bar");
			const full = panel(page, tag === "it").getByTestId("office-editor-layout-full");
			const text = panel(page, tag === "it").getByTestId("office-editor-layout-text");
			await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-mode", "view", {
				timeout: 30_000,
			});
			const dir = process.env.SHOTS_DIR;
			const shot = async (name: string) => {
				if (dir) await bar.screenshot({ path: `${dir}/switch-${tag}-${name}.png` });
			};
			// The switch's left edge, and the bar's right edge it sits against.
			const place = async () => {
				const s = await text.boundingBox();
				const b = await bar.boundingBox();
				if (!s || !b) throw new Error("no box");
				return { right: Math.round(b.x + b.width - (s.x + s.width)) };
			};
			const reading = await place();
			expect(reading.right).toBeLessThan(24);
			await shot("1-full-reading");
			await startEditing(page, tag === "it");
			await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-mode", "edit", {
				timeout: 30_000,
			});
			expect(await place()).toEqual(reading);
			await shot("2-full-editing");
			await text.click();
			await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-type", "mobile", {
				timeout: 30_000,
			});
			expect(await place()).toEqual(reading);
			await shot("3-text-view");
			await full.click();
			await expect(page.getByTestId("stub-editor")).toHaveAttribute("data-type", "desktop", {
				timeout: 30_000,
			});
			expect(await place()).toEqual(reading);
		});
	});
}
