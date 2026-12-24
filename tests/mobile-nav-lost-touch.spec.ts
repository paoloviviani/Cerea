/**
 * C239 (Android PWA): after a delete, taps did nothing anywhere while the app looked normal. The
 * drawer tracks a drag with window-level touch handlers; a touch whose element is removed before
 * the finger lifts never delivers its touchend there, which left the drawer "being dragged" with
 * a full-window overlay (invisible when the drawer is shut). Contract: such a lost gesture never
 * outlives the next touch, and a shut drawer's overlay never takes taps.
 */
import { devices } from "playwright/test";
import { test, expect, E2E_APP_BASE } from "./fixtures";
import { seedUser } from "./machineHarness";
import { SUB } from "./cloudHarness";

const { isMobile, hasTouch, viewport, userAgent, deviceScaleFactor } = devices["Pixel 7"];
test.use({ isMobile, hasTouch, viewport, userAgent, deviceScaleFactor });

test("a swipe whose element vanishes mid-touch does not leave a dead overlay over the page", async ({
	page,
	db,
	session,
}) => {
	await seedUser(db, session.sessionId, SUB);
	await page.goto(`${E2E_APP_BASE}/code`);
	await expect(page.getByRole("button", { name: "Open menu" }).first()).toBeVisible();
	// something under the edge-swipe zone that a re-render can remove while a finger is on it
	await page.evaluate(() => {
		const el = document.createElement("div");
		el.id = "victim";
		el.style.cssText = "position:fixed;left:0;top:300px;width:200px;height:120px;z-index:5";
		document.body.appendChild(el);
	});
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("Input.dispatchTouchEvent", {
		type: "touchStart",
		touchPoints: [{ x: 4, y: 340 }],
	});
	await cdp.send("Input.dispatchTouchEvent", {
		type: "touchMove",
		touchPoints: [{ x: 40, y: 342 }],
	});
	await page.evaluate(() => document.getElementById("victim")?.remove());
	await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	await page.waitForTimeout(500);

	// the next tap lands on the page, not on a leftover layer
	await page.getByRole("button", { name: "Open menu" }).first().tap({ timeout: 5_000 });
	await expect(page.getByRole("button", { name: "Expand Computers" })).toBeVisible({
		timeout: 5_000,
	});
});
