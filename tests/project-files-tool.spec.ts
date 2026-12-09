/**
 * The project-file tools end to end (ADR 0137, step 6): in a project chat the assistant (a mock
 * model) writes a note and keeps a file of the conversation as project files, in the project's
 * space and never pinned; both show in Project files as added by the assistant in the user's chat;
 * a later turn replaces one and lists them; Remove on the card takes a file out of the project.
 *
 * This deployment has no search model and no Postgres, so the files are read but not indexed; that
 * the space is searched in a new chat is covered against a real Postgres by
 * `projectFilesIngest.spec.ts` (the tool's add path is exercised there too).
 */
import { test, expect, E2E_APP_BASE, waitForHydration } from "./fixtures.ts";
import { ObjectId, type Db } from "mongodb";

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

const DECISION = "# Decision\n\nWe settled on the pelican protocol for exports.";
const DECISION_V2 = "# Decision\n\nWe moved to the heron protocol for exports.";
const BUDGET = "Travel budget: 4,200 euros, approved in March.";

test("the assistant keeps a note and a file in the project's files, replaces one, and Remove works", async ({
	page,
	db,
	session,
	mockOpenAI,
}) => {
	test.setTimeout(180_000);
	const userId = await installUserSession(db, session.sessionId);
	const projectId = new ObjectId();
	const now = new Date();
	await db.collection("projects").insertOne({
		_id: projectId,
		userId,
		name: "Grant project",
		instructions: "",
		knowledgeBaseIds: [],
		indexPastChats: false,
		retrievalLimit: 6,
		shares: [],
		createdAt: now,
		updatedAt: now,
	});

	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: "call_note",
				name: "add_project_file",
				arguments: JSON.stringify({ name: "Export decision", text: DECISION }),
			},
			{
				id: "call_file",
				name: "add_project_file",
				arguments: JSON.stringify({ from_file: "budget.md" }),
			},
		],
		content: ["Both", " are", " in", " the", " project."],
		chunkDelayMs: 10,
		finishReason: "stop",
	});

	// A new chat of the project, from its page.
	await page.goto(`${E2E_APP_BASE}/projects/${projectId}`);
	await page.getByRole("button", { name: "New chat" }).first().click();
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	await waitForHydration(page);
	const conversationId = new ObjectId(page.url().split("/").pop() ?? "");
	await page.getByLabel("Upload file").setInputFiles({
		name: "budget.md",
		mimeType: "text/markdown",
		buffer: Buffer.from(BUDGET),
	});
	await expect(page.getByText("budget.md")).toBeVisible();
	await page
		.getByPlaceholder("Ask anything")
		.fill("keep the decision and the budget in the project");
	await page.getByRole("button", { name: "Send message" }).click();

	const assistant = page.locator('[data-message-role="assistant"]').last();
	await expect(assistant).toContainText("Both are in the project.", { timeout: 90_000 });
	await expect(assistant.getByText("Added to project files")).toHaveCount(2, { timeout: 30_000 });
	await expect(assistant).toContainText("Export decision.md");
	await page.screenshot({ path: test.info().outputPath("chat-cards.png"), fullPage: false });

	// Both are rows of the project's own space, the assistant's, in this member's name, never pinned.
	const project = await db.collection("projects").findOne({ _id: projectId });
	expect(project?.memoryBaseId).toBeTruthy();
	const rowsNow = () =>
		db
			.collection("knowledgeDocuments")
			.find({ storeId: new ObjectId(project?.memoryBaseId), projectFile: { $exists: true } })
			.sort({ title: 1 })
			.toArray();
	const rows = await rowsNow();
	expect(rows.map((row) => row.title)).toEqual(["Export decision.md", "budget.md"].sort());
	for (const row of rows) {
		expect(row.projectFile.origin).toBe("assistant");
		expect(row.projectFile.pinned).toBe(false);
		expect(row.projectFile.addedByUserId.toString()).toBe(userId.toString());
		expect(row.projectFile.conversationId.toString()).toBe(conversationId.toString());
		expect(row.text).toBeTruthy();
	}

	// The files list says where each came from.
	await page.goto(`${E2E_APP_BASE}/projects/${projectId}?tab=settings`);
	const docs = page.getByTestId("project-documents");
	await expect(docs.getByText("Export decision.md")).toBeVisible();
	await expect(docs.getByText("budget.md")).toBeVisible();
	await expect(docs.getByText("added by the assistant in your chat")).toHaveCount(2);
	await expect(docs.getByRole("link", { name: "open the chat" })).toHaveCount(2);
	await expect(docs.getByTestId("project-file-pinned")).toHaveCount(0);
	await docs.scrollIntoViewIfNeeded();
	await page.screenshot({ path: test.info().outputPath("project-files.png"), fullPage: false });

	// A later turn in the same chat replaces the note and lists the files.
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: "call_replace",
				name: "replace_project_file",
				arguments: JSON.stringify({ name: "Export decision.md", text: DECISION_V2 }),
			},
			{ id: "call_list", name: "list_project_files", arguments: "{}" },
		],
		content: ["Updated", " it."],
		chunkDelayMs: 10,
		finishReason: "stop",
	});
	await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
	await waitForHydration(page);
	await page.getByPlaceholder("Ask anything").fill("update the decision, then list the files");
	await page.getByRole("button", { name: "Send message" }).click();
	await expect(page.getByText("Updated project file")).toBeVisible({ timeout: 90_000 });
	await expect
		.poll(async () => (await rowsNow()).map((row) => row.text).sort(), { timeout: 30_000 })
		.toEqual([BUDGET, DECISION_V2].sort());
	expect(await rowsNow()).toHaveLength(2);
	// The list answer reached the model: it names both files, and who added them.
	await expect
		.poll(
			async () =>
				JSON.stringify(
					(await mockOpenAI.requests()).filter((r) => r.path === "/v1/chat/completions")
				).includes("added by the assistant in your chat"),
			{ timeout: 30_000 }
		)
		.toBe(true);
	await page.screenshot({ path: test.info().outputPath("chat-replaced.png"), fullPage: false });

	// Remove from the first card: the file leaves the project.
	// The second card is the budget file (the first one was replaced since).
	const card = page.getByText("Added to project files").nth(1).locator("..");
	await card.getByRole("button", { name: "Remove" }).click();
	await expect(card.getByText("removed")).toBeVisible();
	await expect.poll(async () => (await rowsNow()).length).toBe(1);
});
