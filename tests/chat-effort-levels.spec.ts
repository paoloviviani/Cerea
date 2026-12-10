/**
 * The Effort menu offers only the levels the model takes, and a level the
 * provider refuses is a way out rather than a dead end (C280). The owner's
 * case: a Qwen4 on vLLM that takes xhigh, high, low and off, asked for
 * "medium" by a menu that always offered Low, Medium and High.
 *
 * `test-org/artifact-tags` has its levels declared by the catalogue;
 * `test-org/thinking-model` has none declared, so its menu is today's three
 * and only the provider's own refusal says what it takes.
 */
import { test, expect, E2E_APP_BASE } from "./fixtures.ts";
import type { Db } from "mongodb";
import type { Page } from "playwright/test";

const DECLARED = "test-org/artifact-tags";
const UNKNOWN = "test-org/thinking-model";
const QWEN4_LEVELS = ["off", "low", "high", "xhigh"];

async function useModel(db: Db, session: { sessionId: string }, model: string) {
	await db
		.collection("settings")
		.updateOne({ sessionId: session.sessionId }, { $set: { activeModel: model } });
}

async function send(page: Page, text: string) {
	await page.getByPlaceholder("Ask anything").fill(text);
	await page.getByRole("button", { name: "Send message" }).click();
}

async function openEffortMenu(page: Page) {
	await page.getByRole("button", { name: "Model and effort" }).click();
	await page.getByRole("menuitem", { name: /Effort/ }).click();
}

async function efforts(mockOpenAI: {
	requests(): Promise<Array<{ path: string; stream: boolean; body: Record<string, unknown> }>>;
}) {
	return (await mockOpenAI.requests())
		.filter((r) => r.path === "/v1/chat/completions" && r.stream)
		.map((r) => r.body.reasoning_effort);
}

test("the menu lists the model's own levels, and a stored level it does not take goes out as the nearest", async ({
	page,
	db,
	session,
	mockOpenAI,
}) => {
	await useModel(db, session, DECLARED);
	// The person's default for this model was set when it was another model's level.
	await db
		.collection("settings")
		.updateOne(
			{ sessionId: session.sessionId },
			{ $set: { reasoningEffortOverrides: { [DECLARED]: "medium" } } }
		);
	await mockOpenAI.setDefaultScenario({
		content: ["Thought", " it", " over."],
		chunkDelayMs: 5,
		acceptEfforts: QWEN4_LEVELS,
	});
	await page.goto(`${E2E_APP_BASE}/`);

	await openEffortMenu(page);
	for (const level of ["Default", "Off", "Low", "High", "Extra high"]) {
		await expect(page.getByRole("menuitem", { name: level, exact: true })).toBeVisible();
	}
	await expect(page.getByRole("menuitem", { name: "Medium", exact: true })).toHaveCount(0);
	// The row shows what will be sent, not the stored level the model does not take.
	await expect(page.getByRole("menuitem", { name: /Effort/ })).toContainText("High");
	await page.keyboard.press("Escape");

	await send(page, "think");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	await expect(page.getByText("Thought it over.")).toBeVisible({ timeout: 30_000 });
	expect((await efforts(mockOpenAI)).at(-1)).toBe("high");
	await expect(page.getByTestId("effort-refused")).toHaveCount(0);
});

test("a refusal that lists what the model takes is learned: the turn goes through on the nearest level", async ({
	page,
	db,
	session,
	mockOpenAI,
}) => {
	test.setTimeout(90_000);
	await useModel(db, session, UNKNOWN);
	await mockOpenAI.setDefaultScenario({
		content: ["Thought", " it", " over."],
		chunkDelayMs: 5,
		acceptEfforts: QWEN4_LEVELS,
	});
	await page.goto(`${E2E_APP_BASE}/`);
	await openEffortMenu(page);
	await page.getByRole("menuitem", { name: "Medium", exact: true }).click();
	await openEffortMenu(page);
	await expect(page.getByRole("menuitem", { name: /Effort/ })).toContainText("Medium");
	await page.keyboard.press("Escape");

	await send(page, "think");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	// vLLM said "expected xhigh, high, low, or off": the server remembers it and the same turn
	// goes out again on High, so the user is not left with a dead end.
	await expect(page.getByText("Thought it over.")).toBeVisible({ timeout: 30_000 });
	await expect(page.getByTestId("effort-refused")).toHaveCount(0);
	expect((await efforts(mockOpenAI)).slice(-2)).toEqual(["medium", "high"]);

	// The next message does not even try Medium.
	await send(page, "again");
	await expect(page.getByText("Thought it over.").nth(1)).toBeVisible({ timeout: 30_000 });
	expect((await efforts(mockOpenAI)).at(-1)).toBe("high");
	expect((await efforts(mockOpenAI)).filter((e) => e === "medium")).toHaveLength(1);
});

test("a refusal that cannot be learned from shows a card with Change thinking level, and the retry goes out on the level picked", async ({
	page,
	db,
	session,
	mockOpenAI,
}) => {
	test.setTimeout(90_000);
	// Another model, so nothing the other test taught the server applies.
	await useModel(db, session, "test-org/artifact-tool");
	await db
		.collection("settings")
		.updateOne(
			{ sessionId: session.sessionId },
			{ $set: { reasoningOverrides: { "test-org/artifact-tool": true } } }
		);
	await mockOpenAI.setDefaultScenario({
		content: ["Thought", " it", " over."],
		chunkDelayMs: 5,
		acceptEfforts: QWEN4_LEVELS,
		refusalHidesEfforts: true,
	});
	await page.goto(`${E2E_APP_BASE}/`);

	// Nothing declared: the menu is Low, Medium, High, and Medium is chosen.
	await openEffortMenu(page);
	await page.getByRole("menuitem", { name: "Medium", exact: true }).click();
	await openEffortMenu(page);
	await expect(page.getByRole("menuitem", { name: /Effort/ })).toContainText("Medium");
	await page.keyboard.press("Escape");
	await send(page, "think");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);

	const card = page.getByTestId("effort-refused");
	await expect(card).toBeVisible({ timeout: 30_000 });
	await expect(card).toContainText("does not accept the thinking level Medium");
	// In the user's words: the provider's raw text is not the headline.
	await expect(page.getByTestId("turn-failed-reason")).toHaveCount(0);
	await expect(page.getByTestId("turn-failed-retry")).toBeVisible();

	await page.getByTestId("effort-refused-change").click();
	await page.getByTestId("effort-refused-level").filter({ hasText: "High" }).click();

	await expect(page.getByText("Thought it over.")).toBeVisible({ timeout: 30_000 });
	await expect(page.getByTestId("effort-refused")).toHaveCount(0);
	expect((await efforts(mockOpenAI)).at(-1)).toBe("high");

	// The conversation now sits on High.
	await openEffortMenu(page);
	await expect(page.getByRole("menuitem", { name: /Effort/ })).toContainText("High");
});
