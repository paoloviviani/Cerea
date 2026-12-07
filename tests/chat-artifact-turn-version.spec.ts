/**
 * One version per assistant turn (ADR 0135 decision 3): a scripted model edits an artifact
 * three times in one reply and the panel shows ONE version; the next reply is the second.
 */
import { test, expect, E2E_APP_BASE } from "./fixtures.ts";
import type { Db } from "mongodb";
import type { Page } from "playwright/test";

const TOOL_MODEL = "test-org/artifact-tool";
const PANEL_LABEL = "File panel";

async function useModel(db: Db, session: { sessionId: string }, model: string) {
	await db
		.collection("settings")
		.updateOne({ sessionId: session.sessionId }, { $set: { activeModel: model } });
}

async function send(page: Page, text: string) {
	await page.getByPlaceholder("Ask anything").fill(text);
	await page.getByRole("button", { name: "Send message" }).click();
}

const call = (id: string, args: Record<string, unknown>) => ({
	id,
	name: "artifact",
	arguments: JSON.stringify(args),
});

test("three edits in one reply are one version; the next reply is the second", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session, TOOL_MODEL);
	// One reply, three artifact calls: a create and two edits, each of which only matches the
	// text the call before it left, so they must apply one after the other.
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			call("c1", {
				command: "create",
				identifier: "plan",
				type: "markdown",
				title: "Plan",
				content: "# Plan\n\nDraft one.\n",
			}),
			call("c2", {
				command: "update",
				identifier: "plan",
				old_str: "Draft one.",
				new_str: "Draft two.",
			}),
			call("c3", {
				command: "update",
				identifier: "plan",
				old_str: "Draft two.",
				new_str: "Final text.",
			}),
		],
		content: ["Done", "."],
		chunkDelayMs: 10,
	});

	await page.goto(`${E2E_APP_BASE}/`);
	await send(page, "write me a plan");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);

	const panel = page.getByLabel(PANEL_LABEL, { exact: true });
	await expect(panel).toBeVisible({ timeout: 30_000 });
	await expect(panel).toContainText("Final text.", { timeout: 30_000 });
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText("Done.", {
		timeout: 30_000,
	});

	// One version: there is nothing to step back to, and no "v1 / 3".
	await expect(panel.getByRole("button", { name: "Previous version" })).toHaveCount(0);
	await expect(panel.getByText(/v\d+ \/ \d+/)).toHaveCount(0);
	await expect(panel).not.toContainText("Draft one.");
	await expect(panel).not.toContainText("Draft two.");

	// The stored versions agree with the screen.
	const conversation = await db
		.collection("conversations")
		.findOne({ "messages.content": /identifier="plan"/ });
	expect(conversation?.messages.at(-1).oneVersionPerTurn).toBe(true);

	// The model was told each call changed this reply's one version.
	const bodies = (await mockOpenAI.requests())
		.filter((r) => r.path === "/v1/chat/completions")
		.map((r) => JSON.stringify(r.body));
	expect(bodies.some((b) => b.includes("created plan v1"))).toBe(true);
	expect(bodies.some((b) => b.includes("updated plan → v1"))).toBe(true);

	// The next reply is the second version, and the first keeps the reply's final text.
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			call("c4", {
				command: "update",
				identifier: "plan",
				old_str: "Final text.",
				new_str: "Next reply.",
			}),
		],
		content: ["Changed", "."],
		chunkDelayMs: 10,
	});
	await send(page, "change it once more");
	await expect(panel).toContainText("Next reply.", { timeout: 30_000 });
	await expect(panel.getByText("v2 / 2")).toBeVisible({ timeout: 30_000 });
	await panel.getByRole("button", { name: "Previous version" }).click();
	await expect(panel.getByText("v1 / 2")).toBeVisible();
	await expect(panel).toContainText("Final text.");
	await expect(panel).not.toContainText("Draft two.");
});
