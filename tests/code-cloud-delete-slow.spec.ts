/**
 * C239 again (2026-12-15): the owner's environment has sessions, its chat open, and a real
 * container that takes seconds to remove. Contract: while the removal is slow and after it, no
 * page error, no pointer or scroll lock, no overlay left, and the page answers.
 */
import superjson from "superjson";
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

test("a slow removal with sessions and the chat open leaves the page live", async ({
	page,
	db,
	session,
}) => {
	const userId = await seedUser(db, session.sessionId, SUB);
	await seedGrant(db, userId);
	const fakes: FakeMachine[] = [];
	const problems: string[] = [];
	page.on("pageerror", (e) => problems.push(`pageerror ${e}`));
	page.on("console", (m) => {
		// "not settled after 5 s" is expected: the removal here takes 7 s on purpose
		if (
			m.type() === "warning" &&
			m.text().includes("cloud delete") &&
			!m.text().includes("not settled")
		)
			problems.push(m.text());
	});
	try {
		await page.goto(`${E2E_APP_BASE}/code`);
		await openComputers(page);
		await page.getByTestId("cloud-create").first().click();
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
		const id = device._id.toHexString();
		const api = `${E2E_APP_BASE}/api/v2/code`;
		const ws = superjson.parse<{ workspace: { id: string } }>(
			await (
				await page.request.post(`${api}/v1/workspaces?device=${id}`, {
					data: { path: "/work/repo", title: "repo" },
				})
			).text()
		).workspace.id;
		const agent = superjson.parse<{ agent: { id: string } }>(
			await (
				await page.request.post(`${api}/v1/agents?device=${id}`, {
					data: { workspaceId: ws, provider: "opencode", posture: "plan" },
				})
			).text()
		).agent.id;
		await page.goto(`${E2E_APP_BASE}/code?device=${id}&ws=${ws}&agent=${agent}`);
		await openComputers(page);
		await expect(page.getByTestId("device-row")).toBeVisible({ timeout: 15_000 });

		await control("delay", { deleteMs: 7_000 });
		// a pointer, not a script: hover the row, press the ⋯, then the item, then Delete
		await page.getByTestId("device-row").hover();
		await sidebar(page).getByRole("button", { name: "Computer settings" }).click();
		await page.getByRole("menuitem", { name: "Delete cloud environment" }).click();
		await page
			.getByTestId("cloud-delete-confirm")
			.getByRole("button", { name: "Delete", exact: true })
			.click();

		// through the slow removal and after it, every second: nothing locks the page
		for (let i = 0; i < 10; i++) {
			await page.waitForTimeout(1_000);
			const blockers = await page.evaluate(() => {
				const out: string[] = [];
				for (const el of [document.documentElement, document.body])
					if (getComputedStyle(el).pointerEvents === "none") out.push("pointer-events:none");
				if (document.body.style.overflow === "hidden") out.push("overflow:hidden");
				if (document.querySelector("[inert]")) out.push("inert");
				if (document.querySelector("[data-dialog-overlay],[data-menu-content]"))
					out.push("overlay");
				return out;
			});
			expect(blockers).toEqual([]);
		}
		await expect(page.getByTestId("device-row")).toHaveCount(0);
		await page.getByTestId("cloud-create").first().click();
		await expect(sidebar(page).getByTestId("cloud-card")).toBeVisible({ timeout: 15_000 });
		expect(problems).toEqual([]);
	} finally {
		for (const f of fakes) f.close();
	}
});
