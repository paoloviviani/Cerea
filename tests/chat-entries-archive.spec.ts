/**
 * Archiving and deleting what "In this chat" lists, end to end with the mock upstream: a helper's
 * choice survives a reload, deleting removes its stored transcript and leaves its card, and a
 * background task can be deleted once it is no longer working.
 */
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, E2E_APP_URL } from "./fixtures";
import type { ScenarioSelector } from "./mock-openai";
import { seedUser } from "./machineHarness";

const call = (name: string, args: Record<string, unknown>) => ({
	id: `call_${randomUUID().slice(0, 8)}`,
	name,
	arguments: JSON.stringify(args),
});

const panel = (page: Page) => page.getByLabel("In this chat", { exact: true });

/** Open the panel and wait until it has slid in: a click on a moving row misses it. */
async function openPanel(page: Page) {
	await page.getByRole("button", { name: "Open the In this chat panel" }).click();
	await expect(panel(page)).toBeVisible();
	await panel(page).evaluate((el) =>
		Promise.all(
			el
				.getAnimations({ subtree: true })
				.filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
				.map((a) => a.finished.catch(() => undefined))
		)
	);
}

async function newChat(page: Page) {
	const res = await page.request.post(`${E2E_APP_URL}/conversation`, {
		headers: { origin: E2E_APP_URL, "content-type": "application/json" },
		data: { model: "test-org/test-model" },
	});
	expect(res.ok(), await res.text()).toBe(true);
	return ((await res.json()) as { conversationId: string }).conversationId;
}

for (const size of [
	{ name: "desktop", viewport: { width: 1280, height: 800 } },
	{ name: "phone", viewport: { width: 390, height: 844 } },
]) {
	test.describe(`archive and delete in In this chat (${size.name})`, () => {
		test.describe.configure({ timeout: 120_000 });
		test.use({ viewport: size.viewport });

		test("a helper is archived, brought back and deleted; its card stays", async ({
			page,
			db,
			session,
			mockOpenAI,
		}) => {
			await seedUser(db, session.sessionId, `e2e-${randomUUID()}`);
			const other = await newChat(page);
			const id = await newChat(page);
			const chat = { conversationId: new ObjectId(id) };
			await mockOpenAI.setScenario(id, {
				toolCalls: [
					call("delegate", { title: "Sky colour", task: "Find out what colour the sky is." }),
				],
				content: "The helper reported.".split(/(?<= )/),
				chunkDelayMs: 10,
				finishReason: "stop",
				routes: [
					{
						contains: "You are a sub-agent working for another assistant",
						scenario: { nonStreamContent: "The sky is blue." },
					},
				],
			} satisfies ScenarioSelector);
			await page.goto(`${E2E_APP_BASE}/conversation/${id}`);
			await page.getByPlaceholder("Ask anything").fill("delegate: https://example.test/sky");
			await page.getByRole("button", { name: "Send message" }).click();
			const card = page.getByTestId("subagent-card");
			await expect(card.getByTestId("subagent-status")).toContainText("Done", { timeout: 60_000 });
			await expect(page.getByText("The helper reported.")).toBeVisible();
			await expect(page.getByRole("button", { name: "Stop generating" })).toHaveCount(0);

			// Done, so it is under Completed, closed until clicked.
			await openPanel(page);
			await expect(panel(page).getByTestId("subagent-row")).toHaveCount(0);
			await panel(page).getByRole("button", { name: "Completed (1)" }).click();
			await panel(page).getByRole("button", { name: "Manage Sky colour" }).click();
			await page.getByRole("menuitem", { name: "Archive" }).click();
			await expect(panel(page).getByTestId("subagent-row")).toHaveCount(0);

			// Kept across a reload, with its transcript.
			await page.reload();
			await expect(card.getByTestId("subagent-open-transcript")).toBeVisible();
			await openPanel(page);
			await expect(panel(page).getByTestId("subagent-row")).toHaveCount(0);
			await panel(page).getByRole("button", { name: "Archived (1)" }).click();
			await panel(page).getByRole("button", { name: "Manage Sky colour" }).click();
			await page.getByRole("menuitem", { name: "Unarchive" }).click();
			await expect(panel(page).getByTestId("archived-toggle")).toHaveCount(0);
			// After the reload Completed is closed again.
			await panel(page).getByRole("button", { name: "Completed (1)" }).click();

			if (size.name === "desktop") {
				// Leaving for another chat and coming back, without a reload, closes it too.
				await expect(panel(page).getByTestId("completed-entries")).toBeVisible();
				await page.locator(`a[href$="/conversation/${other}"]`).first().click();
				await expect(page).toHaveURL(new RegExp(other));
				await expect(panel(page)).toHaveCount(0);
				await page.locator(`a[href$="/conversation/${id}"]`).first().click();
				await expect(card).toBeVisible();
				await openPanel(page);
				await expect(panel(page).getByRole("button", { name: "Completed (1)" })).toBeVisible();
				await expect(panel(page).getByTestId("completed-entries")).toHaveCount(0);
				await panel(page).getByRole("button", { name: "Completed (1)" }).click();
			}

			expect(await db.collection("subAgentTranscripts").countDocuments(chat)).toBe(1);
			await panel(page).getByRole("button", { name: "Manage Sky colour" }).click();
			await page.getByRole("menuitem", { name: "Delete" }).click();
			await page.getByRole("button", { name: "Delete helper" }).click();
			await expect(panel(page).getByTestId("subagent-row")).toHaveCount(0);
			expect(await db.collection("subAgentTranscripts").countDocuments(chat)).toBe(0);

			await page.reload();
			await expect(card.getByTestId("subagent-transcript-deleted")).toBeVisible();
			await expect(card.getByTestId("subagent-open-transcript")).toHaveCount(0);
			await expect(card.getByTestId("subagent-preview")).toContainText("The sky is blue.");
		});
	});
}

test("a cancelled background task can be deleted, a working one cannot", async ({
	page,
	db,
	session,
	mockOpenAI,
}) => {
	test.setTimeout(120_000);
	await seedUser(db, session.sessionId, `e2e-${randomUUID()}`);
	const id = await newChat(page);
	const chat = { conversationId: new ObjectId(id) };
	await mockOpenAI.setScenario(id, {
		toolCalls: [
			call("task_start", { title: "Sky colour", task: "Find out what colour the sky is." }),
		],
		content: "Started the sky research.".split(/(?<= )/),
		chunkDelayMs: 10,
		finishReason: "stop",
		routes: [
			{
				contains: "You are a sub-agent working in the background",
				scenario: { nonStreamContent: "Blue.", nonStreamDelayMs: 30_000 },
			},
		],
	} satisfies ScenarioSelector);
	await page.goto(`${E2E_APP_BASE}/conversation/${id}`);
	await page.getByPlaceholder("Ask anything").fill("Research the sky at https://example.test/sky");
	await page.getByRole("button", { name: "Send message" }).click();
	await expect(page.getByText("Started the sky research.")).toBeVisible({ timeout: 60_000 });
	await openPanel(page);
	const row = panel(page).getByTestId("background-task-row");
	await expect(row.getByTestId("background-task-state")).toHaveText("Working");
	await expect(row.getByRole("button", { name: "Manage Sky colour" })).toHaveCount(0);
	await row.getByRole("button", { name: "Cancel Sky colour" }).click();
	await expect(row.getByTestId("background-task-state")).toHaveText("Cancelled", {
		timeout: 15_000,
	});
	await row.getByRole("button", { name: "Manage Sky colour" }).click();
	await page.getByRole("menuitem", { name: "Delete" }).click();
	await page.getByRole("button", { name: "Delete task" }).click();
	await expect(row).toHaveCount(0);
	expect(await db.collection("backgroundTasks").countDocuments(chat)).toBe(0);
});
