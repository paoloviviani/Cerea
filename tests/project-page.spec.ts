/**
 * A project is a page: create it, link a knowledge base afterwards (the
 * overlay had no way to), add a project file, pin it and see it reach the
 * model's prompt (ADR 0137), and take a chat out of the project.
 *
 * The knowledge base is a row seeded in Mongo — building one would need the
 * embedding pipeline, and what is under test is the page's attach, not
 * indexing. The user is a real row with a session, as `knowledge-screen.spec`
 * does, because projects need an account.
 */
import { test, expect, seedConversation, E2E_APP_BASE } from "./fixtures.ts";
import { ObjectId, type Db } from "mongodb";
import type { Page } from "playwright/test";

async function installUserSession(db: Db, sessionId: string): Promise<ObjectId> {
	const now = new Date();
	const { insertedId } = await db.collection("users").insertOne({
		name: "E2E Owner",
		username: "e2e-owner",
		hfUserId: "e2e-owner-sub",
		avatarUrl: undefined,
		createdAt: now,
		updatedAt: now,
	});
	await db.collection("sessions").insertOne({
		sessionId,
		userId: insertedId,
		expiresAt: new Date(now.getTime() + 24 * 3600 * 1000),
		createdAt: now,
		updatedAt: now,
		authTime: now,
		oauth: {
			token: { value: "e2e-owner-token", expiresAt: new Date(now.getTime() + 3600 * 1000) },
		},
	});
	await db.collection("settings").updateOne({ sessionId }, { $set: { userId: insertedId } });
	return insertedId;
}

const NOTE = "# Call text\n\nEligible costs include travel.";

test("create a project on its page, attach a base afterwards, add a document, remove a chat", async ({
	page,
	db,
	session,
}) => {
	const userId = await installUserSession(db, session.sessionId);

	// Create.
	await page.goto(`${E2E_APP_BASE}/projects/new`);
	await page.getByLabel("Name").fill("E2E project");
	await page.getByLabel("Instructions", { exact: true }).fill("Answer briefly.");
	// Past chats: ticking the box brings the settings (the embedder shows too
	// where the deployment lists models); no choice is stored for the default.
	await page.getByLabel("Search this project's past chats").check();
	await expect(page.getByLabel("Passages per reply")).toBeVisible();
	await page.getByRole("button", { name: "Create project" }).click();
	await page.waitForURL(/\/projects\/[a-f0-9]{24}$/);
	const projectId = page.url().split("/").pop() ?? "";
	await expect(page.getByRole("heading", { level: 1 })).toContainText("E2E project");
	const created = await db.collection("projects").findOne({ _id: new ObjectId(projectId) });
	expect(created?.instructions).toBe("Answer briefly.");
	expect(created?.knowledgeBaseIds).toEqual([]);
	expect(created?.indexPastChats).toBe(true);
	expect(created?.pastChatsEmbeddingModel).toBeUndefined();

	// A new project opens on its conversations tab; the levels, the linked
	// knowledge bases and the files are on the settings tab.
	await page.goto(`${E2E_APP_BASE}/projects/${projectId}?tab=settings`);

	// The five levels are the index's numbered links, in order, under the two group headings:
	// instructions and notes in full, then the searched ones (files, linked bases, past chats).
	const levels = page.getByTestId("settings-index").locator("a[href^='#project-level-']");
	await expect(levels).toHaveCount(5);
	await expect(levels.nth(1)).toContainText("Project notes");
	await expect(levels.nth(2)).toContainText("Project files");
	await expect(levels.nth(3)).toContainText("Linked knowledge bases");
	await expect(page.getByRole("heading", { name: "Read in full on every message" })).toBeVisible();

	// Link a knowledge base that exists only now.
	const now = new Date();
	await db.collection("vectorStores").insertOne({
		_id: new ObjectId(),
		name: "Call texts",
		ownerId: userId,
		embeddingModel: "",
		dimensions: null,
		chunkChars: 1000,
		chunkOverlap: 100,
		shares: [],
		createdAt: now,
		updatedAt: now,
	});
	await page.reload();
	await page.getByRole("button", { name: "Link Call texts" }).click();
	await expect(page.getByText("Linked knowledge bases (1)")).toBeVisible();
	await expect(page.getByRole("button", { name: "Unlink Call texts" })).toBeVisible();
	await expect
		.poll(async () => {
			const row = await db.collection("projects").findOne({ _id: new ObjectId(projectId) });
			return row?.knowledgeBaseIds?.length;
		})
		.toBe(1);

	// A project file, listed with its size. This deployment has no search model, so the file is
	// read but cannot be indexed: it says why, and can still be pinned.
	await page.getByTestId("project-documents-input").setInputFiles({
		name: "call.md",
		mimeType: "text/markdown",
		buffer: Buffer.from(NOTE),
	});
	const docs = page.getByTestId("project-documents");
	await expect(docs.getByText("call.md")).toBeVisible();
	await expect(docs.getByText(`${NOTE.length} characters`)).toBeVisible({ timeout: 30_000 });
	await expect(docs.getByText("but you can still pin it")).toBeVisible();
	await expect(docs.getByText("1 of 200 files")).toBeVisible();
	const row = await db
		.collection("knowledgeDocuments")
		.findOne({ title: "call.md", projectFile: { $exists: true } });
	expect(row?.projectFile.pinned).toBe(false);
	// The space is the project's own, owned by its owner.
	const spaced = await db.collection("projects").findOne({ _id: new ObjectId(projectId) });
	const space = await db
		.collection("vectorStores")
		.findOne({ _id: new ObjectId(spaced?.memoryBaseId) });
	expect(space?.ownerId.toString()).toBe(userId.toString());

	// Pin it: its whole text is now sent, and the bar counts it.
	await docs.getByRole("button", { name: "Pin call.md" }).click();
	await expect(docs.getByText(`Pinned: ${NOTE.length} of 100,000 characters`)).toBeVisible();
	await expect(docs.getByTestId("project-file-pinned")).toBeVisible();
	await expect
		.poll(async () => {
			const r = await db.collection("knowledgeDocuments").findOne({ _id: row?._id });
			return r?.projectFile?.pinned;
		})
		.toBe(true);

	// A chat, removed from the project and kept.
	const conversationId = await seedConversation(db, session.sessionId, {
		title: "Budget questions",
		raw: { projectId: new ObjectId(projectId), userId },
	});
	await page.goto(`${E2E_APP_BASE}/projects/${projectId}`);
	await expect(page.getByText("Chats (1)")).toBeVisible();
	await page.getByRole("button", { name: "Actions for Budget questions" }).click();
	await page.getByRole("menuitem", { name: "Remove from project" }).click();
	await expect(page.getByText("Chats (0)")).toBeVisible();
	const kept = await db.collection("conversations").findOne({ _id: conversationId });
	expect(kept).not.toBeNull();
	expect(kept?.projectId).toBeUndefined();
});

test("the project page is one column on a phone", async ({ page, db, session }) => {
	await installUserSession(db, session.sessionId);
	await page.setViewportSize({ width: 390, height: 800 });
	await page.goto(`${E2E_APP_BASE}/projects/new`);
	await expect(page.getByLabel("Name")).toBeVisible();
	expect(await horizontalOverflow(page)).toEqual([]);
	const box = await page.getByLabel("Name").boundingBox();
	expect(box?.width ?? 0).toBeGreaterThan(250);
	expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
});

test("@smoke the project page is one column with a section index on a desktop, with nothing scrolling sideways", async ({
	page,
	db,
	session,
}) => {
	await installUserSession(db, session.sessionId);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(`${E2E_APP_BASE}/projects/new`);
	await expect(page.getByLabel("Name")).toBeVisible();
	expect(await horizontalOverflow(page)).toEqual([]);
	// One column in prompt order (name above instructions), with the index to its left.
	const name = await page.getByLabel("Name").boundingBox();
	const instructions = await page.getByLabel("Instructions", { exact: true }).boundingBox();
	expect(name && instructions).toBeTruthy();
	expect(instructions?.y ?? 0).toBeGreaterThan((name?.y ?? 0) + (name?.height ?? 0));
	// The instructions sit inside a card, so they start one card padding in.
	expect(Math.abs((instructions?.x ?? 0) - (name?.x ?? 1))).toBeLessThan(24);
	const index = await page.getByTestId("settings-index").boundingBox();
	expect((index?.x ?? 9999) + (index?.width ?? 0)).toBeLessThanOrEqual(name?.x ?? 0);
	await page.screenshot({ path: test.info().outputPath("desktop.png"), fullPage: true });
});

/** Every element that scrolls sideways (the page itself included): the overflow
 * the user saw was inside the page's own scroll panel, not the document. */
async function horizontalOverflow(page: Page): Promise<string[]> {
	return page.evaluate(() =>
		[document.documentElement, ...document.querySelectorAll<HTMLElement>("body *")]
			.filter((el) => {
				const style = getComputedStyle(el);
				const scrolls = el === document.documentElement || /auto|scroll/.test(style.overflowX);
				return scrolls && el.scrollWidth > el.clientWidth + 1;
			})
			.map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)}`)
	);
}

test("a pinned project file reaches the model on every message, and an unpinned one does not", async ({
	page,
	db,
	session,
	mockOpenAI,
}) => {
	test.setTimeout(150_000);
	const userId = await installUserSession(db, session.sessionId);
	await mockOpenAI.setDefaultScenario({
		content: ["Noted."],
		chunkDelayMs: 10,
		finishReason: "stop",
	});
	const now = new Date();
	const projectId = new ObjectId();
	await db.collection("projects").insertOne({
		_id: projectId,
		userId,
		name: "Pinned",
		description: "",
		instructions: "",
		knowledgeBaseIds: [],
		indexPastChats: false,
		retrievalLimit: 6,
		shares: [],
		createdAt: now,
		updatedAt: now,
	});
	const MARK = "PINNED-MARKER-7f3a9c";

	await page.goto(`${E2E_APP_BASE}/projects/${projectId}?tab=settings`);
	await page.getByTestId("project-documents-input").setInputFiles({
		name: "brief.md",
		mimeType: "text/markdown",
		buffer: Buffer.from(`# Brief\n\n${MARK}: always answer in haiku.`),
	});
	const docs = page.getByTestId("project-documents");
	await expect(docs.getByText("brief.md")).toBeVisible();
	await docs.getByRole("button", { name: "Pin brief.md" }).click();
	await expect(docs.getByTestId("project-file-pinned")).toBeVisible();

	// The chat starts from the project's page, so it belongs to the project like any other.
	let chatUrl = "";
	const ask = async (text: string) => {
		if (!chatUrl) {
			await page.goto(`${E2E_APP_BASE}/projects/${projectId}`);
			await page.getByRole("button", { name: "New chat" }).first().click();
			await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
			chatUrl = page.url();
		} else {
			await page.goto(chatUrl);
		}
		await page.getByRole("combobox").fill(text);
		await page.getByRole("button", { name: "Send message" }).click();
		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText("Noted.", {
			timeout: 90_000,
		});
	};
	const sentWithMark = async () =>
		(await mockOpenAI.requests()).filter((r) => JSON.stringify(r.body).includes(MARK)).length;

	await ask("what did the brief say?");
	expect(await sentWithMark()).toBeGreaterThan(0);

	// Unpinned, it goes back to being searched only: the next message does not carry it.
	await page.goto(`${E2E_APP_BASE}/projects/${projectId}?tab=settings`);
	await docs.getByRole("button", { name: "Unpin brief.md" }).click();
	await expect(docs.getByTestId("project-file-pinned")).toHaveCount(0);
	const before = await sentWithMark();
	await ask("and now?");
	expect(await sentWithMark()).toBe(before);
});
