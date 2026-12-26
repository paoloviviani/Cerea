/**
 * C239 reported from an Android PWA: after deleting a cloud environment, taps do nothing. Contract on
 * a Pixel profile (touch, mobile), with real taps held for 120 ms and a removal that takes 8 s: no
 * page error, nothing locks or covers the page, and the next tap lands.
 */
import type { Locator, Page } from "playwright/test";
import { devices } from "playwright/test";
import { test, expect, E2E_APP_BASE } from "./fixtures";
import { seedUser } from "./machineHarness";
import type { FakeMachine } from "./fake-machine";
import { SUB, connectEnvironment, control, seedGrant } from "./cloudHarness";

// Only the touch and screen of the Pixel: the project picks the browser.
const { isMobile, hasTouch, viewport, userAgent, deviceScaleFactor } = devices["Pixel 7"];
test.use({ isMobile, hasTouch, viewport, userAgent, deviceScaleFactor });
test.beforeEach(async () => {
	await control("reset");
});

/** In the sidebar: the Computers page beside it shows the same states and menu. */
const sidebar = (page: Page) => page.locator("nav.app-sidebar");
const vis = (page: Page, id: string) =>
	sidebar(page).getByTestId(id).locator("visible=true").first();

/** A finger that stays down for a moment, as a real tap does. */
async function tapHeld(page: Page, loc: Locator, holdMs = 120) {
	const box = await loc.boundingBox();
	if (!box) throw new Error("nothing to tap");
	const cdp = await page.context().newCDPSession(page);
	const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
	await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
	await page.waitForTimeout(holdMs);
	await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test("a slow delete on a phone with taps leaves the page answering", async ({
	page,
	db,
	session,
}) => {
	const userId = await seedUser(db, session.sessionId, SUB);
	await seedGrant(db, userId);
	const fakes: FakeMachine[] = [];
	const problems: string[] = [];
	page.on("pageerror", (e) => problems.push(`pageerror ${e}`));
	try {
		await page.goto(`${E2E_APP_BASE}/code`);
		await page.getByRole("button", { name: "Show computers in the menu" }).first().tap();
		await vis(page, "cloud-create").tap();
		await expect(vis(page, "cloud-progress")).toHaveAttribute("data-step", "starting", {
			timeout: 15_000,
		});
		const env = await db.collection("cloudEnvironments").findOne({ userId });
		if (!env) throw new Error("no environment row");
		fakes.push(await connectEnvironment(db, userId, env._id.toHexString()));
		await control("settle", { owner: userId.toHexString(), id: env._id.toHexString() });
		await expect(vis(page, "cloud-state")).toHaveText("Running", { timeout: 20_000 });
		await control("delay", { deleteMs: 8_000 });

		await tapHeld(
			page,
			sidebar(page).getByRole("button", { name: "Computer settings" }).locator("visible=true")
		);
		await tapHeld(page, page.getByRole("menuitem", { name: "Delete cloud environment" }));
		await tapHeld(
			page,
			vis(page, "cloud-delete-confirm").getByRole("button", { name: "Delete", exact: true })
		);

		for (let i = 0; i < 10; i++) {
			await page.waitForTimeout(1_000);
			const covered = await page.evaluate(() => {
				const out: string[] = [];
				for (const el of [document.documentElement, document.body])
					if (getComputedStyle(el).pointerEvents === "none") out.push("pointer-events:none");
				if (document.querySelector("[inert]")) out.push("inert");
				if (document.querySelector("[data-dialog-overlay],[data-menu-content]"))
					out.push("overlay");
				return out;
			});
			expect(covered).toEqual([]);
		}
		await expect(vis(page, "cloud-create")).toBeVisible();
		await vis(page, "cloud-create").tap({ timeout: 5_000 });
		await expect(vis(page, "cloud-card")).toBeVisible({ timeout: 15_000 });
		expect(problems).toEqual([]);
	} finally {
		for (const f of fakes) f.close();
	}
});
