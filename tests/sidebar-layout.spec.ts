/**
 * The sidebar's order, the row of the open page, and its text size: 14px in 32px rows on the
 * desktop (from 768px with a pointer that hovers), menus included; a phone and a touch tablet keep
 * the larger sizes.
 */
import type { Locator, Page } from "playwright/test";
import { ObjectId, type Db } from "mongodb";
import {
	test,
	expect,
	seedConversation,
	waitForHydration,
	E2E_APP_BASE,
	E2E_APP_ORIGIN,
} from "./fixtures.ts";
import { routeComputers } from "./computersStub.ts";

async function signIn(db: Db, sessionId: string): Promise<ObjectId> {
	const now = new Date();
	const { insertedId } = await db.collection("users").insertOne({
		name: "E2E Owner",
		username: "e2e-owner",
		hfUserId: "e2e-owner-sub",
		avatarUrl: undefined,
		createdAt: now,
		updatedAt: now,
	});
	await db.collection("sessions").insertOne({
		sessionId,
		userId: insertedId,
		expiresAt: new Date(now.getTime() + 24 * 3600 * 1000),
		createdAt: now,
		updatedAt: now,
		authTime: now,
		oauth: {
			token: { value: "e2e-owner-token", expiresAt: new Date(now.getTime() + 3600 * 1000) },
		},
	});
	await db.collection("settings").updateOne({ sessionId }, { $set: { userId: insertedId } });
	return insertedId;
}

const fontSize = (at: Locator) => at.evaluate((el) => getComputedStyle(el).fontSize);
const height = (at: Locator) => at.evaluate((el) => el.getBoundingClientRect().height);

async function seed(db: Db, sessionId: string) {
	const userId = await signIn(db, sessionId);
	await seedConversation(db, sessionId, { title: "Weekly notes", raw: { userId } });
}

/** The sizes of the rows, a chat's row and a chat's menu, as `nav` draws them. */
async function sizes(page: Page, nav: Locator) {
	const row = nav.getByTestId("all-chats");
	const projects = nav.getByRole("link", { name: "Projects", exact: true });
	const chat = nav.getByRole("link", { name: "Weekly notes" });
	const found = {
		row: [await fontSize(row), await height(row)],
		branch: await fontSize(projects),
		chat: await fontSize(chat),
		menu: "",
	};
	await chat.locator("..").getByRole("button", { name: "Chat actions" }).click();
	const item = page.getByRole("menuitem", { name: "Rename" });
	await expect(item).toBeVisible();
	found.menu = await fontSize(item);
	await page.keyboard.press("Escape");
	return found;
}

test("@smoke the rows come first, both branches start closed, and the choice is remembered", async ({
	page,
	db,
	session,
}) => {
	await seed(db, session.sessionId);
	await routeComputers(page, [{ id: "d1", name: "e2e box", status: "paired", online: true }]);
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	const nav = page.locator("nav.app-sidebar").filter({ visible: true });

	const names = ["All chats", "Tools", "Resources", "Projects", "Computers", "Weekly notes"];
	const tops: number[] = [];
	for (const name of names) {
		const box = await nav.getByRole("link", { name, exact: true }).boundingBox();
		tops.push(box?.y ?? -1);
	}
	expect(tops).toEqual([...tops].sort((a, b) => a - b));

	for (const branch of ["Projects", "Computers"]) {
		await expect(nav.getByRole("button", { name: `Expand ${branch}` })).toHaveAttribute(
			"aria-expanded",
			"false"
		);
	}
	await expect(nav.getByRole("button", { name: "New project" })).toHaveCount(0);
	await nav.getByRole("button", { name: "Expand Projects" }).click();
	await expect(nav.getByRole("button", { name: "Collapse Projects" })).toBeVisible();
	await page.reload();
	await expect(nav.getByRole("button", { name: "Collapse Projects" })).toBeVisible();
	await expect(nav.getByRole("button", { name: "Expand Computers" })).toBeVisible();
});

test("the row of the open page is highlighted", async ({ page, db, session }) => {
	await seed(db, session.sessionId);
	await routeComputers(page, [{ id: "d1", name: "e2e box", status: "paired", online: true }]);
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	const nav = page.locator("nav.app-sidebar").filter({ visible: true });
	const current = nav.locator('[aria-current="page"]');
	await expect(current).toHaveCount(0);

	for (const [name, path] of [
		["All chats", "/chats"],
		["Resources", "/resources"],
		["Projects", "/projects"],
		["Computers", "/code"],
	]) {
		await nav.getByRole("link", { name, exact: true }).click();
		await page.waitForURL((url) => url.pathname === `${E2E_APP_BASE}${path}`);
		await expect(current).toHaveCount(1);
		await expect(current).toHaveAccessibleName(new RegExp(`^${name}`));
	}
	await expect(page.getByRole("heading", { level: 1, name: "Computers" })).toBeVisible();
});

test("@smoke the desktop sidebar and its menus are 14px, in 32px rows", async ({
	page,
	db,
	session,
}) => {
	await seed(db, session.sessionId);
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	const nav = page.locator("nav.app-sidebar").filter({ visible: true });

	expect(await sizes(page, nav)).toEqual({
		row: ["14px", 32],
		branch: "14px",
		chat: "14px",
		menu: "14px",
	});
	await nav.getByTestId("user-menu-button").click();
	const settings = page.getByRole("menuitem", { name: "Settings" });
	expect([await fontSize(settings), await height(settings)]).toEqual(["14px", 32]);
});

for (const [device, viewport, drawer] of [
	["a phone", { width: 390, height: 844 }, true],
	["a touch tablet", { width: 1024, height: 1366 }, false],
] as const) {
	test(`${device} keeps the larger sidebar and menu text`, async ({
		page,
		browser,
		db,
		session,
	}) => {
		await seed(db, session.sessionId);
		const context = await browser.newContext({
			storageState: await page.context().storageState(),
			baseURL: E2E_APP_ORIGIN,
			viewport,
			hasTouch: true,
			isMobile: true,
		});
		const touch = await context.newPage();
		await touch.goto(`${E2E_APP_BASE}/`);
		await waitForHydration(touch);
		if (drawer) await touch.getByRole("button", { name: "Open menu" }).first().tap();
		const nav = touch.locator("nav.app-sidebar").filter({ visible: true });
		await expect(nav.getByRole("link", { name: "Weekly notes" })).toBeVisible();

		expect(await sizes(touch, nav)).toEqual(
			drawer
				? { row: ["16px", 40], branch: "16px", chat: "16px", menu: "15px" }
				: { row: ["15px", 36], branch: "15px", chat: "15px", menu: "15px" }
		);
		await context.close();
	});
}
