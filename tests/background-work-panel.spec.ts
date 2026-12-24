/**
 * Background work in the "In this chat" panel (ADR 0143), end to end with the mock upstream: a
 * task started by the assistant shows as Working with its progress, can be cancelled and resumed
 * from its row, and its thread opens in a side view. The task's own model calls are told apart
 * from the chat's by the runner's system prompt (`routes`).
 */
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, E2E_APP_URL } from "./fixtures";
import type { MockOpenAIControl } from "./fixtures";
import type { ScenarioSelector } from "./mock-openai";
import { seedUser } from "./machineHarness";

const TASK_PROMPT = "You are a sub-agent working in the background";

const call = (name: string, args: Record<string, unknown>) => ({
	id: `call_${randomUUID().slice(0, 8)}`,
	name,
	arguments: JSON.stringify(args),
});

const assistant = (page: Page) => page.locator('[data-message-role="assistant"]');

test.describe("background work panel", () => {
	test.describe.configure({ timeout: 120_000 });

	async function setup(page: Page, db: Parameters<typeof seedUser>[0], sessionId: string) {
		await seedUser(db, sessionId, `e2e-${randomUUID()}`);
		const res = await page.request.post(`${E2E_APP_URL}/conversation`, {
			headers: { origin: E2E_APP_URL, "content-type": "application/json" },
			data: { model: "test-org/test-model" },
		});
		expect(res.ok(), await res.text()).toBe(true);
		return ((await res.json()) as { conversationId: string }).conversationId;
	}

	async function startTask(
		page: Page,
		mock: MockOpenAIControl,
		conversationId: string,
		taskAnswer: string,
		delayMs: number
	) {
		await mock.setScenario(conversationId, {
			toolCalls: [
				call("task_start", { title: "Sky colour", task: "Find out what colour the sky is." }),
			],
			content: "Started the sky research.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
			routes: [
				{
					contains: TASK_PROMPT,
					scenario: { nonStreamContent: taskAnswer, nonStreamDelayMs: delayMs },
				},
			],
		} satisfies ScenarioSelector);
		await page
			.getByPlaceholder("Ask anything")
			.fill("Research the sky at https://example.test/sky");
		await page.getByRole("button", { name: "Send message" }).click();
		await expect(assistant(page).last()).toContainText("Started the sky research.", {
			timeout: 60_000,
		});
	}

	const panel = (page: Page) => page.getByLabel("In this chat", { exact: true });
	const openPanel = (page: Page) =>
		page.getByRole("button", { name: "Open the In this chat panel" }).click();

	test("a working task shows in the panel; Cancel stops it and Resume asks the assistant to continue", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const conversationId = await setup(page, db, session.sessionId);
		await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
		await startTask(page, mockOpenAI, conversationId, "The sky is blue.", 30_000);
		await openPanel(page);
		const row = panel(page).getByTestId("background-task-row");
		await expect(panel(page).getByTestId("background-work-heading")).toHaveText("Background work");
		await expect(row).toContainText("Sky colour");
		await expect(row.getByTestId("background-task-state")).toHaveText("Working");

		await row.getByRole("button", { name: "Cancel Sky colour" }).click();
		await expect(row.getByTestId("background-task-state")).toHaveText("Cancelled", {
			timeout: 15_000,
		});
		const id = String(
			(
				await db
					.collection("backgroundTasks")
					.findOne({ conversationId: new ObjectId(conversationId) })
			)?._id
		);
		expect((await db.collection("backgroundTasks").findOne({ _id: new ObjectId(id) }))?.state).toBe(
			"cancelled"
		);

		// Resume: the user's message goes into the chat, and the assistant continues the same task.
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [call("task_send", { task_id: id, message: "Carry on from where you stopped." })],
			content: "Continuing the sky research.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
			routes: [
				{
					contains: TASK_PROMPT,
					scenario: { nonStreamContent: "The sky is blue (resumed).", nonStreamDelayMs: 500 },
				},
			],
		} satisfies ScenarioSelector);
		await row.getByRole("button", { name: "Resume Sky colour" }).click();
		await expect(
			page.getByText(/Continue the background task .Sky colour. from where it stopped\./).first()
		).toBeVisible({
			timeout: 30_000,
		});
		await expect(assistant(page).last()).toContainText("Continuing the sky research.", {
			timeout: 60_000,
		});
		await expect
			.poll(
				async () =>
					(await db.collection("backgroundTasks").findOne({ _id: new ObjectId(id) }))?.state,
				{
					timeout: 30_000,
				}
			)
			.toBe("done");
		expect((await db.collection("backgroundTasks").findOne({ _id: new ObjectId(id) }))?.runs).toBe(
			2
		);
	});

	test("a finished task opens in a side view with what it did and wrote, and Back returns to the list", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const conversationId = await setup(page, db, session.sessionId);
		await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
		await startTask(
			page,
			mockOpenAI,
			conversationId,
			"The sky is blue (https://example.org).",
			500
		);
		await expect
			.poll(
				async () =>
					(
						await db
							.collection("backgroundTasks")
							.findOne({ conversationId: new ObjectId(conversationId) })
					)?.state,
				{ timeout: 30_000 }
			)
			.toBe("done");
		await openPanel(page);
		await panel(page).getByRole("button", { name: "Completed (1)" }).click();
		const row = panel(page).getByTestId("background-task-row");
		await expect(row.getByTestId("background-task-state")).toHaveText("Done");
		await row.getByRole("button", { name: "Open Sky colour" }).click();
		const pane = page.getByTestId("background-task-pane");
		await expect(pane.getByTestId("background-task-pane-state")).toHaveText("Done");
		await expect(pane.getByTestId("background-task-result")).toContainText("The sky is blue");
		await expect(pane.getByTestId("background-task-thread")).toContainText(
			"Find out what colour the sky is."
		);
		await pane.getByRole("button", { name: "Back to the list" }).click();
		await expect(panel(page).getByTestId("background-task-row")).toBeVisible();
	});
});
