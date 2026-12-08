/**
 * The project-file tools end to end: in a project chat the assistant (a mock model) writes a note
 * and keeps a file of the conversation as project files; both appear in the project's files with
 * where they came from, and a new chat in the project reads them. Removing one from the card takes
 * it out of the project.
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
const BUDGET = "Travel budget: 4,200 euros, approved in March.";

test("the assistant keeps a note and a file in the project's files, and a new chat reads them", async ({
	page,
	db,
	session,
	mockOpenAI,
}) => {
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
	await expect(assistant).toContainText("Both are in the project.", { timeout: 60_000 });
	await expect(assistant.getByText("Added to project files")).toHaveCount(2, { timeout: 30_000 });
	await expect(assistant).toContainText("Export decision.md");
	await page.screenshot({
		path: test.info().outputPath("chat-cards.png"),
		fullPage: false,
	});

	// Both are stored as the assistant's, indexed like any project file.
	const rows = await db
		.collection("projectDocuments")
		.find({ projectId })
		.sort({ name: 1 })
		.toArray();
	expect(rows.map((row) => row.name)).toEqual(["Export decision.md", "budget.md"].sort());
	for (const row of rows) {
		expect(row.status).toBe("ready");
		expect(row.origin).toEqual({ kind: "assistant", conversationId });
	}

	// The project's files show where each came from.
	await page.goto(`${E2E_APP_BASE}/projects/${projectId}?tab=settings`);
	const docs = page.getByTestId("project-documents");
	await expect(docs.getByText("Export decision.md")).toBeVisible();
	await expect(docs.getByText("budget.md")).toBeVisible();
	await expect(docs.getByText("written by the assistant for you")).toHaveCount(2);
	await expect(docs.getByRole("link", { name: "open the chat" })).toHaveCount(2);
	await docs.scrollIntoViewIfNeeded();
	await page.screenshot({ path: test.info().outputPath("project-files.png"), fullPage: false });

	// A new chat in the project reads them.
	await mockOpenAI.setDefaultScenario({
		content: ["Noted", "."],
		chunkDelayMs: 10,
		finishReason: "stop",
	});
	await page.goto(`${E2E_APP_BASE}/projects/${projectId}`);
	await page.getByRole("button", { name: "New chat" }).first().click();
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	await waitForHydration(page);
	await page.getByPlaceholder("Ask anything").fill("what did we decide about exports?");
	await page.getByRole("button", { name: "Send message" }).click();
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText("Noted.", {
		timeout: 60_000,
	});
	const sent = JSON.stringify(
		(await mockOpenAI.requests()).filter(
			(r) =>
				r.path === "/v1/chat/completions" && JSON.stringify(r.body).includes("what did we decide")
		)
	);
	expect(sent).toContain("pelican protocol");
	expect(sent).toContain("4,200 euros");

	// Remove from the first chat's card: the file leaves the project.
	await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
	await waitForHydration(page);
	const card = page.getByText("Added to project files").first().locator("..");
	await card.getByRole("button", { name: "Remove" }).click();
	await expect(card.getByText("removed")).toBeVisible();
	await expect
		.poll(async () => db.collection("projectDocuments").countDocuments({ projectId }))
		.toBe(1);
});
