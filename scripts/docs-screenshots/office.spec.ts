/**
 * Screenshots of the office work (native documents, decks, tables, the Office editor) for the docs
 * and the landing page, taken from the real app with fake data: the hermetic e2e stack, a user
 * called Ada, sample content only. How to run it: docs/dev/ui-screenshots.md. PNGs land in
 * $SHOTS_OUT; finish.py turns them into the WebP files the docs and the landing page use.
 *
 * The Office editor shots need a real Euro-Office server (E2E_REAL_DS_URL, E2E_REAL_DS_SECRET_FILE,
 * see tests/office-editor-real.spec.ts) and are skipped without one.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { GridFSBucket, ObjectId, type Db } from "mongodb";
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE } from "../../tests/fixtures.ts";
import { TITLES, signInAda, useModel, send, retitle, phonePage } from "./common.ts";

const OUT = process.env.SHOTS_OUT ?? "/var/tmp/shots-tmp/out";
mkdirSync(OUT, { recursive: true });
const ONLY = process.env.SHOTS_ONLY; // a regexp on the test title

test.use({
	viewport: { width: 1440, height: 900 },
	deviceScaleFactor: 1.25,
	timezoneId: "Europe/Rome",
	locale: "en-GB",
});
// eslint-disable-next-line no-empty-pattern
test.beforeEach(({}, info) => {
	if (ONLY && !new RegExp(ONLY).test(info.title)) test.skip();
});

const PANEL = "File panel";
const panelOf = (page: Page) => page.getByLabel(PANEL, { exact: true });

/** Drag the pane's edge to the left, so the pane gets about half the window. */
async function widen(page: Page, toX = 700) {
	const grip = panelOf(page).getByRole("separator");
	const box = await grip.boundingBox();
	if (!box) throw new Error("no resize handle");
	await page.mouse.move(box.x + 2, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(toX, box.y + box.height / 2, { steps: 8 });
	await page.mouse.up();
	await page.waitForTimeout(400);
}

async function shoot(page: Page, name: string) {
	await page.waitForTimeout(800);
	await page.screenshot({ path: `${OUT}/${name}.png`, scale: "css" });
}

const UPDATE = `# Volunteer programme: spring update

A short update for the trustees on sign-ups, the new training days and the budget for the autumn intake.

## Where we are

- Sign-ups are up **18 percent** on last spring
- Fifty-two new volunteers have finished their induction
- The training days now run twice a month

## Budget for the autumn intake

| Item          | Spring | Autumn |
| ------------- | -----: | -----: |
| Training days |  2,400 |  3,600 |
| Materials     |    900 |  1,100 |
| Travel costs  |  1,250 |  1,500 |
| **Total**     |  4,550 |  6,200 |

Growth in the budget is $g = \\frac{6200 - 4550}{4550} \\approx 36\\%$, mostly from the extra training days.

## Next steps

- [x] Draft the update
- [ ] Confirm the venue for the training days
- [ ] Send the revised budget to the board before the January meeting
`;

const DECK = `---
title: Volunteer programme
theme: cerea
---

# Volunteer programme

Spring update for the trustees

Note: Welcome everyone, five minutes on where the programme stands.

---

## Where we are

- Sign-ups up **18 percent** on last spring
- Fifty-two new volunteers inducted
- Training days now run twice a month

---

## Autumn intake

### Budget

- Training days: 3,600
- Materials: 1,100
- Travel: 1,500

|||

### Timeline

- January: venue confirmed
- February: applications open
- March: first training day

---

## Decision for today

Approve the autumn budget of **6,200** so applications can open in February.
`;

const TABLE = `Region,Volunteers,Hours,Satisfaction
North,64,812,4.6
East,48,590,4.4
South,71,934,4.7
West,39,455,4.2
Online,55,640,4.5
`;

async function artifactChat(
	page: Page,
	db: Db,
	userId: ObjectId,
	mockOpenAI: { setDefaultScenario(s: unknown): Promise<void> },
	art: { id: string; type: string; title: string; content: string },
	user: string,
	reply: string
) {
	await useModel(db, userId, "test-org/artifact-tool");
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: "call_art",
				name: "artifact",
				arguments: JSON.stringify({
					command: "create",
					identifier: art.id,
					type: art.type,
					title: art.title,
					content: art.content,
				}),
			},
		],
		content: [reply],
		chunkDelayMs: 5,
	});
	await page.goto(`${E2E_APP_BASE}/`);
	await send(page, user);
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	await expect(page.getByText(reply.slice(0, 20)).first()).toBeVisible({ timeout: 30_000 });
	await retitle(db, page, art.title);
	await page.goto(`${page.url().split("?")[0]}?artifact=${art.id}`);
	await expect(panelOf(page)).toBeVisible({ timeout: 30_000 });
	await widen(page);
}

const WRITE_UPDATE = "Write a one-page update for the trustees on the volunteer programme.";
const UPDATE_REPLY =
	"I've written the update as a document. Press Edit to change it yourself, or ask me to change it.";

for (const scheme of ["light", "dark"] as const) {
	test(`office document editor ${scheme}`, async ({ page, db, session, mockOpenAI }) => {
		await page.emulateMedia({ colorScheme: scheme });
		const userId = await signInAda(db, session, TITLES);
		await artifactChat(
			page,
			db,
			userId,
			mockOpenAI,
			{
				id: "update",
				type: "markdown",
				title: "Volunteer programme: spring update",
				content: UPDATE,
			},
			WRITE_UPDATE,
			UPDATE_REPLY
		);
		const panel = panelOf(page);
		await expect(panel.getByRole("heading", { name: "Where we are" })).toBeVisible();
		await panel.getByTestId("artifact-edit-button").click();
		await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
			timeout: 20_000,
		});
		await panel.locator(".ProseMirror").getByText("Confirm the venue").click();
		await page.mouse.move(300, 880);
		await shoot(page, `office-document-${scheme}`);
		if (scheme === "light") {
			// The / menu on an empty line.
			await page.keyboard.press("Control+End");
			await page.keyboard.press("Enter");
			await page.keyboard.press("Enter");
			await page.keyboard.type("/");
			await expect(panel.getByText(/Heading|Table|Math/).first()).toBeVisible();
			await shoot(page, "office-document-slash");
			await page.keyboard.press("Escape");
		}
	});
}

test("office document export menu", async ({ page, db, session, mockOpenAI }) => {
	const userId = await signInAda(db, session, TITLES);
	await artifactChat(
		page,
		db,
		userId,
		mockOpenAI,
		{
			id: "update",
			type: "markdown",
			title: "Volunteer programme: spring update",
			content: UPDATE,
		},
		WRITE_UPDATE,
		UPDATE_REPLY
	);
	const panel = panelOf(page);
	await expect(panel.getByRole("heading", { name: "Where we are" })).toBeVisible();
	await panel.getByTestId("export-button").click();
	await expect(panel.getByTestId("export-docx")).toBeVisible();
	await shoot(page, "office-document-export");
});

test("office document assistant working", async ({ page, db, session, mockOpenAI }) => {
	const userId = await signInAda(db, session, TITLES);
	await artifactChat(
		page,
		db,
		userId,
		mockOpenAI,
		{
			id: "update",
			type: "markdown",
			title: "Volunteer programme: spring update",
			content: UPDATE,
		},
		WRITE_UPDATE,
		UPDATE_REPLY
	);
	const panel = panelOf(page);
	await panel.getByTestId("artifact-edit-button").click();
	await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
		timeout: 20_000,
	});
	const editor = panel.locator(".ProseMirror");
	await editor.getByText("Confirm the venue").click();
	await page.keyboard.press("End");
	await page.keyboard.insertText(" (the community hall)");
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: "call_upd",
				name: "artifact",
				arguments: JSON.stringify({
					command: "update",
					identifier: "update",
					old_str: "Fifty-two new volunteers",
					new_str: "Fifty-two new volunteers (forty in the autumn)",
				}),
			},
		],
		content: ["Done: I added the autumn figure to the second point."],
		chunkDelayMs: 4000,
		initialDelayMs: 4000,
	});
	await send(page, "Add how many joined in the autumn to the second point.");
	await expect(panel.getByTestId("artifact-editor")).toContainText(/assistant/i, {
		timeout: 30_000,
	});
	await page.mouse.move(300, 880);
	await shoot(page, "office-document-turns");
});

for (const scheme of ["light", "dark"] as const) {
	test(`office document phone ${scheme}`, async ({ browser, page, db, session, mockOpenAI }) => {
		await page.emulateMedia({ colorScheme: scheme });
		const userId = await signInAda(db, session, TITLES);
		await artifactChat(
			page,
			db,
			userId,
			mockOpenAI,
			{
				id: "update",
				type: "markdown",
				title: "Volunteer programme: spring update",
				content: UPDATE,
			},
			WRITE_UPDATE,
			UPDATE_REPLY
		);
		const phone = await phonePage(browser, page);
		await phone.emulateMedia({ colorScheme: scheme });
		await phone.goto(page.url());
		await phone.getByText("Volunteer programme: spring update").first().click();
		const panel = panelOf(phone);
		await expect(panel.getByRole("heading", { name: "Where we are" })).toBeVisible({
			timeout: 20_000,
		});
		await panel.getByTestId("artifact-edit-button").click();
		await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
			timeout: 20_000,
		});
		await shoot(phone, `office-document-phone-${scheme}`);
		await phone.context().close();
	});
}

for (const scheme of ["light", "dark"] as const) {
	test(`office deck ${scheme}`, async ({ page, db, session, mockOpenAI }) => {
		await page.emulateMedia({ colorScheme: scheme });
		const userId = await signInAda(db, session, TITLES);
		await artifactChat(
			page,
			db,
			userId,
			mockOpenAI,
			{
				id: "autumn-deck",
				type: "slides",
				title: "Volunteer programme deck",
				content: scheme === "dark" ? DECK.replace("theme: cerea", "theme: cerea-dark") : DECK,
			},
			"Make me a short deck for the trustees meeting.",
			"Here is the deck: four slides, with speaker notes. Present it from here, or send it to PowerPoint."
		);
		const panel = panelOf(page);
		await expect(panel.getByTestId("slides-counter")).toBeVisible({ timeout: 30_000 });
		await panel.getByRole("button", { name: "Next slide" }).click();
		await panel.getByRole("button", { name: "Next slide" }).click();
		await expect(panel.getByTestId("slides-pptx")).toBeVisible();
		await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
		await page.mouse.move(300, 880);
		await shoot(page, `office-deck-${scheme}`);
	});
}

test("office table", async ({ page, db, session, mockOpenAI }) => {
	const userId = await signInAda(db, session, TITLES);
	await artifactChat(
		page,
		db,
		userId,
		mockOpenAI,
		{ id: "volunteers", type: "table", title: "Volunteers by region", content: TABLE },
		"Put the volunteer numbers by region in a table.",
		"Here is the table. Edit any cell yourself, or export it to Excel."
	);
	await expect(panelOf(page).getByRole("table")).toBeVisible({ timeout: 30_000 });
	await page.mouse.move(300, 880);
	await shoot(page, "office-table");
});

// ---- The Office editor, against a real Euro-Office server -----------------------------------

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const NAME = "Spring update.docx";

async function seedOffice(db: Db, userId: ObjectId, prompt: string, answer: string) {
	await db.collection("codeExecutionOutputs").deleteMany({});
	const id = new ObjectId();
	const now = new Date();
	const mk = (
		from: string,
		content: string,
		extra: Record<string, unknown> = {},
		ancestors: string[] = [],
		children: string[] = []
	) => ({ id: "", from, content, ancestors, children, createdAt: now, updatedAt: now, ...extra });
	const ids = ["a1a1a1a1", "b2b2b2b2", "c3c3c3c3"].map((s) => `${s}-0000-4000-8000-000000000000`);
	const bytes = readFileSync(new URL("./sample-update.docx", import.meta.url));
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const bucket = new GridFSBucket(db, { bucketName: "codeOutputs" });
	const gridFsId = new ObjectId();
	await new Promise<void>((resolve, reject) => {
		const stream = bucket.openUploadStreamWithId(gridFsId, `${id.toString()}-${sha256}`);
		stream.once("finish", () => resolve());
		stream.once("error", reject);
		stream.end(bytes);
	});
	const messages = [
		{ ...mk("system", ""), id: ids[0], children: [ids[1]] },
		{ ...mk("user", prompt), id: ids[1], ancestors: [ids[0]], children: [ids[2]] },
		{
			...mk("assistant", answer),
			id: ids[2],
			ancestors: [ids[0], ids[1]],
			updates: [
				{
					type: "codeExecution",
					subtype: "resolved",
					executionId: "e-1",
					outcome: { ok: true, stdout: "", stderr: "" },
					files: [{ name: NAME, size: bytes.byteLength, sha256 }],
				},
				{ type: "finalAnswer", text: answer, interrupted: false },
			],
		},
	];
	await db.collection("conversations").insertOne({
		_id: id,
		userId,
		model: "test-org/test-model",
		title: "Spring update for the trustees",
		rootMessageId: ids[0],
		messages,
		createdAt: now,
		updatedAt: now,
	} as never);
	await db.collection("codeExecutionOutputs").insertOne({
		_id: new ObjectId(),
		conversationId: id,
		sha256,
		name: NAME,
		mime: DOCX_MIME,
		size: bytes.byteLength,
		gridFsId,
		version: 1,
		tool: "doc_create",
		createdAt: now,
	});
	return id;
}

const REAL = !!process.env.E2E_REAL_DS_URL;
const OFFICE_PROMPT = "Update the volunteer figures in the spring update and show me the changes.";
const OFFICE_ANSWER =
	"I've updated the figures and shown each change as a tracked change, so you can accept or reject it.";

for (const scheme of ["light", "dark"] as const) {
	test(`office editor pane ${scheme}`, async ({ page, db, session }) => {
		test.skip(!REAL, "needs a real Euro-Office server (E2E_REAL_DS_URL)");
		test.setTimeout(240_000);
		await page.emulateMedia({ colorScheme: scheme });
		const userId = await signInAda(db, session, TITLES);
		const id = await seedOffice(db, userId, OFFICE_PROMPT, OFFICE_ANSWER);
		await page.goto(`${E2E_APP_BASE}/conversation/${id.toString()}`);
		await page.getByRole("button", { name: "Open files panel" }).click();
		await page
			.getByLabel("Files panel", { exact: true })
			.getByRole("button", { name: `Open ${NAME} in panel` })
			.click();
		const panel = panelOf(page);
		await expect(panel.locator("iframe")).toBeVisible({ timeout: 120_000 });
		await widen(page);
		await page.waitForTimeout(9000);
		await page.mouse.move(300, 880);
		await shoot(page, `office-editor-reading-${scheme}`);
		// Edit: the tracked changes show in the text.
		await panel.getByTestId("office-editor-edit").click();
		await page.waitForTimeout(10_000);
		await page.mouse.move(300, 880);
		await shoot(page, `office-editor-${scheme}`);
	});
}

test("office editor phone", async ({ browser, page, db, session }) => {
	test.skip(!REAL, "needs a real Euro-Office server (E2E_REAL_DS_URL)");
	test.setTimeout(240_000);
	const userId = await signInAda(db, session, TITLES);
	const id = await seedOffice(db, userId, OFFICE_PROMPT, OFFICE_ANSWER);
	const phone = await phonePage(browser, page);
	await phone.goto(`${E2E_APP_BASE}/conversation/${id.toString()}`);
	await phone.getByRole("button", { name: "Open files panel" }).click();
	await phone
		.getByLabel("Files panel", { exact: true })
		.getByRole("button", { name: `Open ${NAME} in panel` })
		.click();
	const panel = panelOf(phone);
	await expect(panel.locator("iframe")).toBeVisible({ timeout: 120_000 });
	await phone.waitForTimeout(12000);
	await shoot(phone, "office-editor-phone");
	await phone.context().close();
});
