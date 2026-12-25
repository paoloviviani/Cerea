/**
 * A link the chat never saw is marked once the reply ends, without a reload and after one; the
 * address the user wrote is not.
 */
import { test, expect, E2E_APP_BASE } from "./fixtures.ts";

test("@smoke an invented link is marked, the user's is not", async ({ page, mockOpenAI }) => {
	await mockOpenAI.setDefaultScenario({
		content: ["Your [page](https://site.org/given) ", "and [another](https://site.org/invented)."],
		chunkDelayMs: 10,
		finishReason: "stop",
	});

	await page.goto(`${E2E_APP_BASE}/`);
	await page.getByPlaceholder("Ask anything").fill("compare site.org/given with others");
	await page.getByRole("button", { name: "Send message" }).click();
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);

	const answer = page.locator('[data-message-role="assistant"]').last();
	const marks = answer.locator("[data-link-mark]");
	const check = async () => {
		await expect(marks).toHaveCount(1, { timeout: 30_000 });
		await expect(
			answer.locator('a[href="https://site.org/invented"] + [data-link-mark]')
		).toHaveCount(1);
		await expect(marks).toHaveAccessibleName("Not seen in this chat");
		await expect(answer.locator("[data-link-note]")).toHaveText(
			"Links with this mark did not appear in anything this chat read or was given. Check them before you rely on them."
		);
		await expect(answer.locator("[data-link-note]")).toBeVisible();
	};
	await check();
	await page.reload();
	await check();
});
