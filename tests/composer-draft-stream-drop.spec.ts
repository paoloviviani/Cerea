/**
 * A send the server accepted must not put its text back in the composer when
 * the reply stream is cut mid-way (a dropped connection, a phone going to
 * sleep). The text lives in the thread; restoring it left the sent message
 * sitting in the box, and in storage, after a successful send.
 */
import { test, expect, E2E_APP_BASE } from "./fixtures.ts";

const SEND = { name: "Send message" };

test("a reply stream cut mid-way leaves the composer empty, not holding the sent text", async ({
	page,
	mockOpenAI,
}) => {
	test.setTimeout(60_000);
	await mockOpenAI.setDefaultScenario({
		content: Array.from({ length: 40 }, (_, i) => `word${i} `),
		chunkDelayMs: 300,
		finishReason: "stop" as const,
	});
	// The server gets the whole request; the browser loses the reply's events, as a
	// network drop would.
	let cut = false;
	await page.route(/\/api\/v3\/conversations\/[^/]+\/messages\/[^/]+\/events/, (route) => {
		if (cut) return route.continue();
		cut = true;
		return route.abort("connectionreset");
	});

	await page.goto(`${E2E_APP_BASE}/`);
	await page.getByPlaceholder("Ask anything").fill("this was sent");
	await page.getByRole("button", SEND).click();
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	const conversationId = page.url().split("/").pop() ?? "";

	await expect(page.getByLabel("Chat messages").getByText("this was sent")).toBeVisible();
	// The cut really happened, and the reply still arrives whole.
	await expect.poll(() => cut).toBe(true);
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText("word39", {
		timeout: 30_000,
	});
	await expect(page.getByRole("button", { name: "Stop generating" })).toBeHidden();
	// The box and what a reload would restore both stay empty.
	await expect.poll(() => page.getByPlaceholder("Ask anything").inputValue()).toBe("");
	await expect
		.poll(() =>
			page.evaluate((id) => localStorage.getItem(`cerea:composer-draft:chat:${id}`), conversationId)
		)
		.toBeNull();
});

test("a send the server rejects puts its text back in the composer", async ({ page }) => {
	await page.route(/\/api\/v3\/conversations\/[a-f0-9]{24}\/messages$/, async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		await route.fulfill({
			status: 429,
			contentType: "application/problem+json",
			body: JSON.stringify({ status: 429, code: "rate_limited", detail: "Too many requests" }),
		});
	});

	await page.goto(`${E2E_APP_BASE}/`);
	await page.getByPlaceholder("Ask anything").fill("never accepted");
	await page.getByRole("button", SEND).click();
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	await expect(page.getByPlaceholder("Ask anything")).toHaveValue("never accepted");
});
