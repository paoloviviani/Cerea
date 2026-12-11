/**
 * The new-chat welcome screen: logo and catchphrase centred in the empty area, no line
 * under the greeting, and (desktop only) the starter chips just above the composer, as wide as it.
 * The chips go once the conversation starts. A phone (390x844) never shows them.
 */
import { test, expect, waitForHydration } from "./fixtures.ts";
import type { Locator } from "playwright/test";

async function boxOf(el: Locator) {
	const r = await el.boundingBox();
	if (!r) throw new Error("element has no box");
	return r;
}

const VIEWPORTS = [
	{ name: "desktop", width: 1280, height: 800 },
	{ name: "phone", width: 390, height: 844 },
];

for (const vp of VIEWPORTS) {
	test(`welcome screen at ${vp.name}: no subtitle, chips above the composer (desktop only)`, async ({
		page,
	}) => {
		await page.setViewportSize({ width: vp.width, height: vp.height });
		await page.goto("/");
		await waitForHydration(page);

		// The hermetic stack has no app name, so the greeting row is the logo alone.
		const logo = page.getByTestId("intro-slot").locator("svg.ridge-mark");
		await expect(logo).toBeVisible();
		await expect(page.getByTestId("intro-subline")).toHaveCount(0);
		await expect(page.getByText("What can I help you with today")).toHaveCount(0);

		const pills = page.getByTestId("starters");
		if (vp.name === "phone") {
			// A phone never shows the starter chips; the composer stands alone under the greeting.
			await expect(pills).toHaveCount(0);
			const phoneForm = await boxOf(
				page.locator("form").filter({ has: page.getByPlaceholder("Ask anything") })
			);
			const phoneLogo = await boxOf(logo);
			expect(phoneLogo.y + phoneLogo.height).toBeLessThan(phoneForm.y);
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
			).toBe(true);
			return;
		}
		await expect(pills).toBeVisible();
		await expect(page.getByTestId("starter-draft")).toBeVisible();
		const composer = page.locator("form").filter({ has: page.getByPlaceholder("Ask anything") });
		const title = await boxOf(logo);
		const row = await boxOf(pills);
		const form = await boxOf(composer);

		// Logo, then pills, then composer, with the pills right above the composer.
		expect(title.y + title.height).toBeLessThan(row.y);
		expect(row.y + row.height).toBeLessThanOrEqual(form.y);
		expect(form.y - (row.y + row.height)).toBeLessThan(24);
		// As wide as the composer.
		expect(Math.abs(row.x - form.x)).toBeLessThan(2);
		expect(Math.abs(row.width - form.width)).toBeLessThan(2);
		// Logo and catchphrase stay centred horizontally.
		expect(Math.abs(title.x + title.width / 2 - (form.x + form.width / 2))).toBeLessThan(12);

		// Every pill stays visible inside the composer's width (wrapping on a phone), and
		// nothing overflows the page.
		for (const id of ["draft", "analyse", "plan", "cerea"]) {
			const pill = await boxOf(page.getByTestId(`starter-${id}`));
			expect(pill.x).toBeGreaterThanOrEqual(form.x - 1);
			expect(pill.x + pill.width).toBeLessThanOrEqual(form.x + form.width + 1);
		}
		if (vp.name === "desktop") {
			const first = await boxOf(page.getByTestId("starter-draft"));
			const last = await boxOf(page.getByTestId("starter-cerea"));
			expect(Math.abs(first.y - last.y)).toBeLessThan(2);
		}
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
		).toBe(true);
	});
}

test("a beginning goes into the composer, and the chips go once the chat starts", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto("/");
	await waitForHydration(page);
	await page.getByTestId("starter-plan").click();
	await expect(page.getByPlaceholder("Ask anything")).toHaveValue("Help me plan ");
	await page.getByPlaceholder("Ask anything").press("Enter");
	await expect(page.getByTestId("starters")).toHaveCount(0);
});
