/**
 * A helper (sub-agent) that needs the person's approval asks through the parent turn's card
 * instead of being refused (ADR 0147, C317). In Ask mode the scripted assistant delegates a job;
 * the helper's own requests (told apart by its system prompt) call the mock connector's `add`,
 * which writes nothing but declares no read-only hint, so it asks. The card names the helper; the
 * helper's call runs only after the click, the helper carries on and the turn answers.
 */
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, MOCK_MCP_URL, waitForHydration } from "./fixtures";
import type { MockOpenAIControl } from "./fixtures";
import { seedUser } from "./machineHarness";

/** The words only a delegated helper's system prompt carries. */
const HELPER_PROMPT = "You are a sub-agent working for another assistant";

type Db = Parameters<typeof seedUser>[0];

async function setup(db: Db, sessionId: string) {
	const userId = await seedUser(db, sessionId, `e2e-${randomUUID()}`);
	await db.collection("settings").updateOne({ userId }, { $set: { toolApprovalPolicy: "manual" } });
	const id = new ObjectId();
	await db.collection("mcpConnectors").insertOne({
		_id: id,
		userId: new ObjectId(),
		scope: "deployment",
		name: "Mock",
		url: MOCK_MCP_URL,
		auth: "none",
		probedAt: new Date(),
		tools: [{ name: "add", description: "Adds two numbers and returns the sum." }],
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	await db.collection("connectorModes").insertOne({
		_id: new ObjectId(),
		key: `connector:${id}`,
		mode: "on",
		alwaysLoaded: true,
		createdAt: new Date(),
		updatedAt: new Date(),
	});
}

async function delegateAndAsk(page: Page, mock: MockOpenAIControl, answer: string) {
	await mock.setDefaultScenario({
		toolCalls: [
			{
				id: "call_delegate",
				name: "delegate",
				arguments: JSON.stringify({
					title: "Add the numbers",
					task: "Add 2 and 3 with the add tool and tell me the sum.",
				}),
			},
		],
		content: [answer],
		chunkDelayMs: 10,
		finishReason: "stop",
		routes: [
			{
				contains: HELPER_PROMPT,
				scenario: {
					toolCalls: [{ id: "call_add", name: "add", arguments: JSON.stringify({ a: 2, b: 3 }) }],
					nonStreamContent: "The helper says the sum is 5.",
				},
			},
		],
	});
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	await page.getByPlaceholder("Ask anything").fill("delegate the sum");
	await page.getByRole("button", { name: "Send message" }).click();
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	return page.locator('[data-message-role="assistant"]').last();
}

test.describe("a helper that needs approval", () => {
	test.describe.configure({ timeout: 180_000 });

	test("asks through the turn's card, runs after Allow once, carries on and the turn answers", async ({
		page,
		db,
		session,
		mockOpenAI,
		mockMcp,
	}) => {
		await setup(db, session.sessionId);
		await mockMcp.reset();
		const last = await delegateAndAsk(page, mockOpenAI, "Helper reported.");

		// The card is in the parent's message and says the helper is the one asking.
		await expect(last.getByRole("button", { name: "Allow once" })).toBeVisible({ timeout: 60_000 });
		await expect(last.getByTestId("approval-title")).toContainText("Helper “Add the numbers”");
		await expect(last.getByTestId("subagent-status")).toContainText("Waiting for you");
		// Nothing ran while it waits.
		expect((await mockMcp.calls()).filter((c) => c.name === "add")).toHaveLength(0);

		await last.getByRole("button", { name: "Allow once" }).click();

		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
			"Helper reported.",
			{ timeout: 60_000 }
		);
		expect((await mockMcp.calls()).filter((c) => c.name === "add")).toHaveLength(1);
		await expect(last.getByTestId("subagent-status")).toContainText("Done");
	});

	test("on Deny the call never runs, the helper carries on and the turn still answers", async ({
		page,
		db,
		session,
		mockOpenAI,
		mockMcp,
	}) => {
		await setup(db, session.sessionId);
		await mockMcp.reset();
		const last = await delegateAndAsk(page, mockOpenAI, "Helper reported without it.");

		await expect(last.getByRole("button", { name: "Deny" })).toBeVisible({ timeout: 60_000 });
		await last.getByRole("button", { name: "Deny" }).click();

		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
			"Helper reported without it.",
			{ timeout: 60_000 }
		);
		expect((await mockMcp.calls()).filter((c) => c.name === "add")).toHaveLength(0);
		await expect(last.getByTestId("subagent-status")).toContainText("Done");
	});

	test("Stop ends a helper that carried on after Allow: the turn does not answer, and the next message works", async ({
		page,
		db,
		session,
		mockOpenAI,
		mockMcp,
	}) => {
		await setup(db, session.sessionId);
		await mockMcp.reset();
		const last = await delegateAndAsk(page, mockOpenAI, "Helper reported.");
		const allow = last.getByRole("button", { name: "Allow once" });
		await expect(allow).toBeVisible({ timeout: 60_000 });

		// From here the helper's model takes its time, so the Stop finds it at work.
		await mockOpenAI.setDefaultScenario({
			content: ["The turn went on."],
			chunkDelayMs: 10,
			finishReason: "stop",
			routes: [
				{
					contains: HELPER_PROMPT,
					scenario: { nonStreamContent: "Too late.", nonStreamDelayMs: 20_000 },
				},
			],
		});
		await allow.click();
		await expect
			.poll(async () => (await mockMcp.calls()).filter((c) => c.name === "add").length, {
				timeout: 60_000,
			})
			.toBe(1);
		await page.getByRole("button", { name: "Stop generating" }).click();

		await expect(last.getByTestId("subagent-status")).toContainText("Stopped", { timeout: 10_000 });
		const conversationId = new ObjectId(page.url().split("/").at(-1));
		await expect
			.poll(
				async () => (await db.collection("turnStates").findOne({ conversationId }))?.status ?? null
			)
			.not.toBe("running");

		await page.getByPlaceholder("Ask anything").fill("never mind");
		await page.getByRole("button", { name: "Send message" }).click();
		await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
			"The turn went on.",
			{ timeout: 60_000 }
		);

		// Longer than the helper's model would have taken: nothing came back to the stopped turn.
		await page.waitForTimeout(20_000);
		await page.reload();
		await expect(page.getByText("delegate the sum", { exact: true }).last()).toBeVisible();
		await expect(page.getByText("never mind", { exact: true }).last()).toBeVisible();
		await expect(page.locator('[data-message-role="assistant"]')).toHaveCount(2);
		await expect(page.locator('[data-message-role="assistant"]').first()).not.toContainText(
			"The turn went on."
		);
		await expect(page.getByText("Too late.")).toHaveCount(0);
		await expect(last).toContainText("The turn went on.");
	});
});
