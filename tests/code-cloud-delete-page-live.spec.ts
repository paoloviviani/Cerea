/**
 * C239 (v0.74.0): after deleting a cloud environment the whole window stopped answering clicks.
 * Contract: once the environment is deleted (⋯ menu path on the list row, or the card's own
 * Delete button; chat open or not; desktop and phone widths) the page is live: no pointer lock or
 * scroll lock on body, nothing inert, no overlay left, and another control answers.
 */
import type { Locator, Page } from "playwright/test";
import type { Db, ObjectId } from "mongodb";
import { test, expect, E2E_APP_BASE, openComputers } from "./fixtures";
import { seedUser } from "./machineHarness";
import type { FakeMachine } from "./fake-machine";
import { SUB, connectEnvironment, control, seedGrant } from "./cloudHarness";

test.beforeEach(async () => {
	await control("reset");
});

/** On a phone the panel is rendered twice (the drawer and the wide-screen column): the visible one. */
/** In the sidebar: the Computers page beside it shows the same states and menu. */
const sidebar = (page: Page) => page.locator("nav.app-sidebar");
const vis = (page: Page, id: string) =>
	sidebar(page).getByTestId(id).locator("visible=true").first();

const inViewport = (loc: Locator) =>
	expect(loc)
		.toBeInViewport({ timeout: 1_000 })
		.then(
			() => true,
			() => false
		);

async function blockers(page: Page) {
	return await page.evaluate(() => {
		const out: string[] = [];
		for (const el of [document.documentElement, document.body]) {
			if (getComputedStyle(el).pointerEvents === "none")
				out.push(`${el.tagName} pointer-events:none`);
		}
		if (document.body.style.overflow === "hidden") out.push("body overflow:hidden");
		for (const el of document.querySelectorAll("[inert]")) out.push(`inert ${el.tagName}`);
		for (const el of document.querySelectorAll("[data-dialog-overlay],[data-menu-content]"))
			out.push(`left over ${el.tagName}`);
		return out;
	});
}

/** The machine tree: the Computers branch, on a phone inside the drawer. */
async function openAgents(page: Page) {
	const branch = page.getByRole("button", { name: /^(Expand|Collapse) Computers$/ });
	if (!(await branch.isVisible().catch(() => false))) {
		const opener = page.getByRole("button", { name: "Show computers in the menu" });
		const menu = page.getByRole("button", { name: "Open menu" });
		if (
			await opener
				.first()
				.isVisible()
				.catch(() => false)
		)
			await opener.first().click();
		else await menu.first().click();
	}
	await openComputers(page);
}

async function runningEnvironment(page: Page, db: Db, userId: ObjectId, fakes: FakeMachine[]) {
	await page.goto(`${E2E_APP_BASE}/code`);
	await openAgents(page);
	await vis(page, "cloud-create").click();
	await expect(vis(page, "cloud-card")).toBeVisible();
	await expect
		.poll(async () => await db.collection("cloudEnvironments").countDocuments({ userId }))
		.toBe(1);
	await expect(vis(page, "cloud-progress")).toHaveAttribute("data-step", "starting", {
		timeout: 15_000,
	});
	const env = await db.collection("cloudEnvironments").findOne({ userId });
	if (!env) throw new Error("no environment row");
	fakes.push(await connectEnvironment(db, userId, env._id.toHexString()));
	await control("settle", { owner: userId.toHexString(), id: env._id.toHexString() });
	await expect(vis(page, "cloud-state")).toHaveText("Running", { timeout: 20_000 });
	const device = await db
		.collection("codeDevices")
		.findOne({ userId, cloudEnvironmentId: env._id });
	if (!device) throw new Error("no device row");
	return device._id.toHexString();
}

for (const viewport of [
	{ name: "desktop", width: 1280, height: 800 },
	{ name: "phone", width: 390, height: 844 },
]) {
	// The phone's drawer closes when a chat opens, so its chat-open flow is the desktop one's.
	for (const chatOpen of viewport.name === "phone" ? [false] : [false, true]) {
		for (const path of ["row-menu", "row-menu-fast"] as const) {
			test(`${path}: deleting an environment leaves the page live (${viewport.name}, chat ${chatOpen ? "open" : "closed"})`, async ({
				page,
				db,
				session,
			}) => {
				await page.setViewportSize({ width: viewport.width, height: viewport.height });
				const userId = await seedUser(db, session.sessionId, SUB);
				await seedGrant(db, userId);
				const fakes: FakeMachine[] = [];
				try {
					const deviceId = await runningEnvironment(page, db, userId, fakes);
					if (chatOpen) {
						await page.goto(`${E2E_APP_BASE}/code?device=${deviceId}&ws=ws-1&agent=agent-1`);
					} else {
						await page.goto(`${E2E_APP_BASE}/code`);
					}
					if (!(await vis(page, "device-row").isVisible())) await openAgents(page);
					await expect(vis(page, "device-row")).toBeVisible({ timeout: 15_000 });
					await sidebar(page)
						.getByRole("button", { name: "Computer settings" })
						.locator("visible=true")
						.click();
					// While the menu is open nothing locks the page (the lock is what a vanishing row strands).
					await expect(
						page.getByRole("menuitem", { name: "Delete cloud environment" })
					).toBeVisible();
					await page.waitForTimeout(300);
					expect(await blockers(page)).toEqual([]);
					const del = page.getByRole("menuitem", { name: "Delete cloud environment" });
					if (path === "row-menu-fast") {
						// the item chosen in the same task the menu opened in
						await del.evaluate((el) => (el as HTMLElement).click());
					} else {
						await del.click();
					}
					await page
						.getByTestId("cloud-delete-confirm")
						.getByRole("button", { name: "Delete", exact: true })
						.click();
					await expect(vis(page, "device-row")).toHaveCount(0, { timeout: 20_000 });
					await page.waitForTimeout(500);
					expect(await blockers(page)).toEqual([]);
					// the pane left the chat, so a phone's drawer has closed: open it again
					if (!(await inViewport(vis(page, "cloud-create")))) await openAgents(page);
					await vis(page, "cloud-create").click({ timeout: 5_000 });
					await expect(vis(page, "cloud-card")).toBeVisible({ timeout: 15_000 });
				} finally {
					for (const f of fakes) f.close();
				}
			});
		}
	}

	test(`card: deleting an environment from its card leaves the page live (${viewport.name})`, async ({
		page,
		db,
		session,
	}) => {
		await page.setViewportSize({ width: viewport.width, height: viewport.height });
		const userId = await seedUser(db, session.sessionId, SUB);
		await seedGrant(db, userId);
		const fakes: FakeMachine[] = [];
		try {
			await runningEnvironment(page, db, userId, fakes);
			// stop it so its card shows Delete (a stopped environment keeps no row-less card; the row's menu stops)
			await sidebar(page)
				.getByRole("button", { name: "Computer settings" })
				.locator("visible=true")
				.click();
			await page.getByRole("menuitem", { name: "Stop" }).click();
			await expect(vis(page, "cloud-state")).toHaveText("Stopped", { timeout: 15_000 });
			expect(await blockers(page)).toEqual([]);
			await sidebar(page)
				.getByRole("button", { name: "Computer settings" })
				.locator("visible=true")
				.click();
			await page.getByRole("menuitem", { name: "Delete cloud environment" }).click();
			await page
				.getByTestId("cloud-delete-confirm")
				.getByRole("button", { name: "Delete", exact: true })
				.click();
			await expect(vis(page, "device-row")).toHaveCount(0, { timeout: 20_000 });
			await page.waitForTimeout(500);
			expect(await blockers(page)).toEqual([]);
			await vis(page, "cloud-create").click({ timeout: 5_000 });
		} finally {
			for (const f of fakes) f.close();
		}
	});
}
