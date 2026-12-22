/**
 * A foreground sub-agent's transcript, end to end with the mock upstream: a `delegate` call that
 * makes a tool call which fails. It is listed in "In this chat" while it works, its transcript
 * opens from the card and from the list with the reason of the failure, and it survives a reload.
 */
import { randomUUID } from "node:crypto";
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, E2E_APP_URL } from "./fixtures";
import type { ScenarioSelector } from "./mock-openai";
import { seedUser } from "./machineHarness";

const HELPER_PROMPT = "You are a sub-agent working for another assistant";

const call = (name: string, args: Record<string, unknown>) => ({
	id: `call_${randomUUID().slice(0, 8)}`,
	name,
	arguments: JSON.stringify(args),
});

const panel = (page: Page) => page.getByLabel("In this chat", { exact: true });
const openPanel = (page: Page) =>
	page.getByRole("button", { name: "Open the In this chat panel" }).click();

test.describe("sub-agent transcript", () => {
	test.describe.configure({ timeout: 120_000 });

	test("a working helper is listed, its transcript opens from the card and the list, and stays", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		await seedUser(db, session.sessionId, `e2e-${randomUUID()}`);
		const res = await page.request.post(`${E2E_APP_URL}/conversation`, {
			headers: { origin: E2E_APP_URL, "content-type": "application/json" },
			data: { model: "test-org/test-model" },
		});
		expect(res.ok(), await res.text()).toBe(true);
		const { conversationId } = (await res.json()) as { conversationId: string };
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [
				call("delegate", {
					title: "Sky colour",
					task: "Find out what colour the sky is, starting from https://example.test/sky",
				}),
			],
			content: "The helper reported.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
			routes: [
				{
					contains: HELPER_PROMPT,
					scenario: {
						toolCalls: [call("web_fetch", { url: "https://example.test/sky" })],
						nonStreamContent: "The page could not be read.",
						// Each of its two model calls is slow, so it can be watched working.
						nonStreamDelayMs: 7_000,
					},
				},
			],
		} satisfies ScenarioSelector);
		await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
		await page.getByPlaceholder("Ask anything").fill("delegate: https://example.test/sky");
		await page.getByRole("button", { name: "Send message" }).click();

		const card = page.getByTestId("subagent-card");
		await expect(card.getByTestId("subagent-status")).toContainText("Working", {
			timeout: 60_000,
		});

		// Listed while it works, and opened from the list.
		await openPanel(page);
		const row = panel(page).getByTestId("subagent-row");
		await expect(row).toContainText("Sky colour");
		await expect(row.getByTestId("subagent-row-state")).toHaveText("Working");
		await row.getByRole("button", { name: "Open Sky colour" }).click();
		const pane = page.getByTestId("subagent-pane");
		await expect(pane.getByTestId("subagent-pane-state")).toHaveText("Working");
		await expect(pane.getByTestId("transcript")).toContainText("Find out what colour the sky is");
		// The failed call shows while it still works, with its reason and no click.
		await expect(pane.getByTestId("transcript-reason")).toBeVisible({ timeout: 30_000 });
		await expect(pane.getByTestId("subagent-pane-state")).toHaveText("Working");

		await expect(pane.getByTestId("subagent-pane-state")).toHaveText("Done", { timeout: 60_000 });
		await expect(pane.getByTestId("transcript")).toContainText("The page could not be read.");

		await page.reload();
		await expect(card.getByTestId("subagent-status")).toContainText("Done");
		await card.getByRole("button", { name: "Open the transcript of Sky colour" }).click();
		await expect(pane.getByTestId("transcript-reason")).toBeVisible();
		const fetched = pane.getByRole("button", { name: /read example\.test/ });
		await fetched.click();
		await expect(pane.getByTestId("transcript-arguments")).toContainText("example.test/sky");

		await pane.getByRole("button", { name: "Back to the list" }).click();
		await expect(panel(page).getByTestId("subagent-row-state")).toHaveText("Done");
	});
});
