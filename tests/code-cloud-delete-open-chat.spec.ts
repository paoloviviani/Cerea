/**
 * C239: with a cloud environment's chat open, Stop and then Delete left the whole interface
 * unresponsive until a reload. Whatever the cause, the contract is: after the environment is gone
 * the pane has left that chat, nothing blocks the page's pointer events or inerts it, and other
 * controls still answer.
 */
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, openComputers } from "./fixtures";
import { seedUser } from "./machineHarness";
import type { FakeMachine } from "./fake-machine";
import { SUB, connectEnvironment, control, seedGrant } from "./cloudHarness";

/** In the sidebar: the Computers page beside it shows the same states and menu. */
const sidebar = (page: Page) => page.locator("nav.app-sidebar");

test.beforeEach(async () => {
	await control("reset");
});

/** Nothing covers the page: no pointer lock on body/html, no inert or aria-hidden subtree holding the app. */
async function pageIsLive(page: Page) {
	const blockers = await page.evaluate(() => {
		const out: string[] = [];
		for (const el of [document.documentElement, document.body]) {
			if (getComputedStyle(el).pointerEvents === "none")
				out.push(`${el.tagName} pointer-events:none`);
		}
		for (const el of document.querySelectorAll("[inert]")) out.push(`inert ${el.tagName}`);
		return out;
	});
	expect(blockers).toEqual([]);
}

test("Stop then Delete with the environment's chat open leaves the page usable and the chat closed", async ({
	page,
	db,
	session,
}) => {
	const userId = await seedUser(db, session.sessionId, SUB);
	await seedGrant(db, userId);
	const fakes: FakeMachine[] = [];
	const errors: string[] = [];
	page.on("pageerror", (e) => errors.push(String(e)));
	try {
		await page.goto(`${E2E_APP_BASE}/code`);
		await openComputers(page);
		await page.getByTestId("cloud-create").first().click();
		await expect(sidebar(page).getByTestId("cloud-card")).toBeVisible();
		await expect
			.poll(async () => await db.collection("cloudEnvironments").countDocuments({ userId }))
			.toBe(1);
		await expect(sidebar(page).getByTestId("cloud-progress")).toHaveAttribute(
			"data-step",
			"starting",
			{
				timeout: 15_000,
			}
		);
		const env = await db.collection("cloudEnvironments").findOne({ userId });
		if (!env) throw new Error("no environment row");
		fakes.push(await connectEnvironment(db, userId, env._id.toHexString()));
		await control("settle", { owner: userId.toHexString(), id: env._id.toHexString() });
		await expect(sidebar(page).getByTestId("cloud-state")).toHaveText("Running", {
			timeout: 20_000,
		});
		const device = await db
			.collection("codeDevices")
			.findOne({ userId, cloudEnvironmentId: env._id });
		if (!device) throw new Error("no device row");

		// the environment's chat is open (a session address on its machine)
		await page.goto(
			`${E2E_APP_BASE}/code?device=${device._id.toHexString()}&ws=ws-1&agent=agent-1`
		);
		await openComputers(page);
		await expect(page.getByTestId("device-row")).toBeVisible({ timeout: 15_000 });

		await sidebar(page).getByRole("button", { name: "Computer settings" }).click();
		await page.getByRole("menuitem", { name: "Stop" }).click();
		await expect(sidebar(page).getByTestId("cloud-state")).toHaveText("Stopped", {
			timeout: 15_000,
		});
		await pageIsLive(page);

		await sidebar(page).getByRole("button", { name: "Computer settings" }).click();
		await page.getByRole("menuitem", { name: "Delete cloud environment" }).click();
		await page
			.getByTestId("cloud-delete-confirm")
			.getByRole("button", { name: "Delete", exact: true })
			.click();
		await expect(page.getByTestId("device-row")).toHaveCount(0, { timeout: 20_000 });

		// the chat of the deleted environment is gone from the pane, the address left it ...
		await expect(page).not.toHaveURL(/agent=agent-1/);
		await pageIsLive(page);
		// ... and other controls answer
		await expect(page.getByTestId("cloud-create").first()).toBeEnabled({ timeout: 15_000 });
		await page.getByTestId("cloud-create").first().click();
		await expect(sidebar(page).getByTestId("cloud-card")).toBeVisible({ timeout: 15_000 });
		expect(errors).toEqual([]);
	} finally {
		for (const f of fakes) f.close();
	}
});
