/**
 * The assistant's `schedule` tool follows the chat's own choice (ADR 0147): Ask shows a card and the
 * schedule exists only once it is confirmed, Allow makes it at once with no card.
 */
import { randomUUID } from "node:crypto";
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, waitForHydration } from "./fixtures";
import { seedUser } from "./machineHarness";

const proposal = (name: string) => ({
	toolCalls: [
		{
			id: `call_${randomUUID()}`,
			name: "schedule",
			arguments: JSON.stringify({
				name,
				prompt: "Remind me to send the weekly report.",
				recurrence: { type: "weekly", day: 5, at: "16:00" },
				timezone: "Europe/Rome",
			}),
		},
	],
	content: ["All set."],
	finishReason: "stop" as const,
});

async function ask(page: Page): Promise<void> {
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	await page.getByPlaceholder("Ask anything").fill("Remind me every Friday at 4 pm");
	await page.getByRole("button", { name: "Send message" }).click();
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
}

test("the assistant's schedule asks on Ask and is made at once on Allow", async ({
	page,
	db,
	session,
	mockOpenAI,
}) => {
	test.setTimeout(120_000);
	const userId = await seedUser(db, session.sessionId, `e2e-${randomUUID()}`);
	const choose = (toolApprovalPolicy: string) =>
		db.collection("settings").updateOne({ userId }, { $set: { toolApprovalPolicy } });
	const schedules = () => db.collection("schedules").find({}).toArray();
	const create = page.getByRole("button", { name: "Create schedule" });
	const answer = page.locator('[data-message-role="assistant"]').last();

	await choose("manual");
	await mockOpenAI.setDefaultScenario(proposal("Asked first"));
	await ask(page);
	await expect(create).toBeVisible({ timeout: 30_000 });
	expect(await schedules()).toEqual([]);
	await create.click();
	await expect(answer).toContainText("All set.", { timeout: 30_000 });
	expect((await schedules()).map((s) => s.name)).toEqual(["Asked first"]);

	await choose("always-allow");
	await mockOpenAI.setDefaultScenario(proposal("Made at once"));
	await ask(page);
	await expect(answer).toContainText("All set.", { timeout: 30_000 });
	await expect(create).toHaveCount(0);
	expect((await schedules()).map((s) => s.name)).toEqual(["Asked first", "Made at once"]);

	await page.goto(`${E2E_APP_BASE}/tools/schedules`);
	await expect(page.getByTestId("schedule-row").filter({ hasText: "Made at once" })).toBeVisible();

	// A scheduled run plans another check of its own schedule. A cap, so that the weekly timetable
	// cannot be sooner than the check whenever this runs.
	await db
		.collection("schedules")
		.updateOne({ name: "Made at once" }, { $set: { maxOccurrences: 5 } });
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: `call_${randomUUID()}`,
				name: "this_schedule",
				arguments: JSON.stringify({
					action: "check_again",
					in_minutes: 30,
					note: "The report is not sent yet.",
				}),
			},
		],
		content: ["I will look again."],
		finishReason: "stop" as const,
	});
	await page.goto(`${E2E_APP_BASE}/tools/schedules`);
	const row = page.getByTestId("schedule-row").filter({ hasText: "Made at once" });
	await row.getByRole("button", { name: "Run now" }).click();
	await expect(row.getByTestId("planned-check")).toContainText("Checks again", { timeout: 60_000 });
	await expect(row.getByTestId("planned-check")).toContainText("The report is not sent yet.");
});
