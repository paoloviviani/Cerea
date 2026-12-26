/**
 * The sidebar's one list, against the fake machine: a chat whose agent session waits says "Needs
 * you", opening it lands on the session, answering clears the mark; a session no chat started has
 * its own row; Computers starts closed and stays open after a reload.
 */
import { ObjectId, type Db } from "mongodb";
import type { Locator } from "playwright/test";
import {
	test,
	expect,
	seedConversation,
	waitForHydration,
	E2E_APP_BASE,
	openComputers,
	stubCodeStatus,
} from "./fixtures";
import { openShop, phonePage } from "../scripts/docs-screenshots/common";

test("@smoke a chat with a waiting session says so, and opening it leads to the session", async ({
	page,
	db,
	session,
	seedConversation,
}) => {
	await stubCodeStatus(page);
	const shop = await openShop(page, db, session);
	shop.fake.onOp<{ requestId: string }>("permission.reply", ({ requestId }) => {
		shop.pending.splice(
			shop.pending.findIndex((p) => p.request.id === requestId),
			1
		);
		const transcript = shop.model.transcripts.get(shop.waiting);
		if (transcript) {
			transcript.permissions = [];
			transcript.status = "idle";
		}
		const own = shop.model.sessions.find((s) => s.id === shop.waiting);
		if (own) Object.assign(own, { status: "idle", pendingPermissions: 0 });
		return {};
	});

	const user = await db.collection("users").findOne({});
	const conversationId = await seedConversation({
		title: "Coupon fix",
		raw: { userId: user?._id },
		messages: [
			{ from: "system", content: "" },
			{ from: "user", content: "Ask an agent to fix the coupon" },
			{
				from: "assistant",
				content: "I started a session for it.",
				extra: {
					updates: [
						{
							type: "agentSession",
							action: "started",
							deviceId: shop.deviceId,
							workspaceId: "ws-shop",
							sessionId: shop.waiting,
							title: "Fix coupon rounding",
							labels: { device: "ada-workstation", workspace: "shop-api" },
						},
						{ type: "finalAnswer", text: "I started a session for it.", interrupted: false },
					],
				},
			},
		],
	});
	// A second chat sent a message to that session, and to one that no chat started.
	const messengerId = await seedConversation({
		title: "Ask around",
		raw: { userId: user?._id },
	});
	const link = (sessionId: string, title: string, startedIn: ObjectId | null) => ({
		_id: new ObjectId(),
		userId: user?._id,
		deviceId: shop.deviceId,
		sessionId,
		conversationId: new ObjectId(messengerId),
		startedIn,
		title,
		machine: "ada-workstation",
		workspaceId: "ws-shop",
		workspace: "shop-api",
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	const cartTotals = shop.model.sessions.find((s) => s.title === "Check cart totals");
	if (!cartTotals) throw new Error("the shop has no session of its own to message");
	Object.assign(cartTotals, { status: "busy" });
	await db
		.collection("agentSessionChats")
		.insertMany([
			link(shop.waiting, "Fix coupon rounding", new ObjectId(conversationId)),
			link(cartTotals.id, "Check cart totals", null),
		]);

	// Pairing opened the Computers branch: forget it, to see the list as a new user does.
	await page.evaluate(() => localStorage.removeItem("nav.computers.open"));
	await page.goto(`${E2E_APP_BASE}/`);
	const list = page.getByTestId("sidebar-list");
	const chatRow = list.locator("div.group", { hasText: "Coupon fix" });
	await expect(chatRow.getByTestId("session-mark")).toHaveText("Needs you", { timeout: 30_000 });
	// The chat's session is not listed; the others have rows of their own.
	const sessionRows = list.getByTestId("session-list-row");
	const cartRow = sessionRows.filter({ hasText: "Check cart totals" });
	await expect(cartRow.getByTestId("session-mark")).toHaveText("Working");
	await expect(sessionRows.filter({ hasText: "Fix coupon rounding" })).toHaveCount(0);
	// The chat that only sent the two a message has no mark of theirs.
	const messengerRow = list.locator("div.group", { hasText: "Ask around" });
	await expect(messengerRow).toBeVisible();
	await expect(messengerRow.getByTestId("session-mark")).toHaveCount(0);

	// Computers is closed until opened, and stays open after a reload.
	const computers = page.getByRole("button", { name: /^(Expand|Collapse) Computers$/ });
	await expect(computers).toHaveAttribute("aria-expanded", "false");
	await expect(page.getByTestId("computers-online")).toHaveText("1 online");
	await openComputers(page);
	await expect(page.getByTestId("device-rail")).toBeVisible();
	await page.reload();
	await expect(computers).toHaveAttribute("aria-expanded", "true");
	await expect(page.getByTestId("device-rail")).toBeVisible();

	// Opening the chat from its marked row shows the waiting session, as "Answer" does.
	await expect(chatRow.getByTestId("session-mark")).toHaveText("Needs you", { timeout: 30_000 });
	await chatRow.getByRole("link", { name: "Coupon fix" }).click();
	await page.waitForURL(`**/conversation/${conversationId}`);
	const pane = page.getByTestId("agent-session-pane");
	await expect(pane).toBeVisible({ timeout: 30_000 });
	await pane.getByRole("button", { name: "Allow once" }).click();
	await expect(chatRow.getByTestId("session-mark")).toHaveCount(0, { timeout: 30_000 });
});

test("a link in a dialog keeps client-side navigation while the computers' menus are mounted", async ({
	page,
	db,
	session,
}) => {
	// The New menu's and the computers tree's menu portals, mounted on <body>, made the phone's
	// section switcher (a dialog) load the whole page again.
	await stubCodeStatus(page);
	await openShop(page, db, session); // signs in, with agents on
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(`${E2E_APP_BASE}/tools`);
	// Not "networkidle": the streams of the waiting sessions stay open. The bar is drawn once the
	// computers have been read, which is when the menus are there.
	await expect(page.getByTestId("needs-you-inbox")).toBeVisible({ timeout: 30_000 });
	await page.waitForTimeout(500);
	await page.evaluate(() => ((window as { kept?: boolean }).kept = true));
	await page.getByRole("button", { name: /Tools sections:/ }).click();
	await page.getByRole("link", { name: "Transcription" }).click();
	await expect(page).toHaveURL(/\/tools\/transcription$/);
	// A full load would follow the address change at once; give it time to happen.
	await page.waitForTimeout(1500);
	expect(await page.evaluate(() => (window as { kept?: boolean }).kept)).toBe(true);
});

/** A signed-in user, and a project of theirs holding two chats. */
async function seedProjectChats(db: Db, sessionId: string) {
	const now = new Date();
	const { insertedId: userId } = await db.collection("users").insertOne({
		username: "e2e-owner",
		name: "E2E Owner",
		hfUserId: "e2e-owner-sub",
		createdAt: now,
		updatedAt: now,
	});
	await db.collection("sessions").insertOne({
		sessionId,
		userId,
		expiresAt: new Date(now.getTime() + 24 * 3600 * 1000),
		createdAt: now,
		updatedAt: now,
		oauth: { token: { value: "t", expiresAt: new Date(now.getTime() + 3600 * 1000) } },
	});
	await db.collection("settings").updateOne({ sessionId }, { $set: { userId } });
	const projectId = new ObjectId();
	await db.collection("projects").insertOne({
		_id: projectId,
		userId,
		name: "Budget",
		instructions: "",
		knowledgeBaseIds: [],
		indexPastChats: false,
		retrievalLimit: 6,
		shares: [],
		createdAt: now,
		updatedAt: now,
	});
	for (const title of ["Travel costs", "Hotel bookings", "Office rent"]) {
		await seedConversation(db, sessionId, { title, raw: { userId, projectId } });
	}
}

test("a rename started by a double click survives the chat's page opening", async ({
	page,
	db,
	session,
}) => {
	await seedConversation(db, session.sessionId, { title: "Travel costs" });
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	// The page of the chat arrives while the user is typing.
	let arrive = () => {};
	const held = new Promise<void>((resolve) => (arrive = resolve));
	await page.route(/conversation/, async (route) => {
		await held;
		await route.continue();
	});
	const list = page.locator("nav.app-sidebar").getByTestId("sidebar-list");
	await list.getByRole("link", { name: "Travel costs" }).dblclick();
	const box = list.locator("div.group input");
	await expect(box).toBeFocused();
	await page.keyboard.type("Train");
	arrive();
	await page.waitForURL(/\/conversation\//);
	await expect(page.locator("textarea").first()).toBeVisible();
	await page.waitForTimeout(300); // the message box takes the focus two frames after the page opens
	await expect(box).toBeFocused();
	await page.keyboard.type(" fares");
	await page.keyboard.press("Enter");
	await expect(list.getByRole("link", { name: "Train fares" })).toBeVisible();
});

test("opening another page during a rename saves it and gives the message box the focus", async ({
	page,
	db,
	session,
}) => {
	await seedConversation(db, session.sessionId, { title: "Travel costs" });
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	const list = page.locator("nav.app-sidebar").getByTestId("sidebar-list");
	const link = list.getByRole("link", { name: "Travel costs" });
	await link.click();
	await expect(page.getByText("seeded answer")).toBeVisible();
	await page.evaluate(() => {
		const counted = window as { renameFocus?: number };
		counted.renameFocus = 0;
		document.addEventListener("focusin", (event) => {
			if (!(event.target as Element).matches(".app-sidebar input")) return;
			counted.renameFocus = (counted.renameFocus ?? 0) + 1;
		});
	});
	await link.dblclick();
	// The click's own navigation starts a moment later and would win over a shortcut pressed before
	// it. The box takes the focus when the edit opens, and again when that navigation is over.
	await page.waitForFunction(() => (window as { renameFocus?: number }).renameFocus === 2);
	await page.keyboard.type("Train fares");
	await page.keyboard.press("ControlOrMeta+Shift+O");
	await expect(list.getByRole("link", { name: "Train fares" })).toBeVisible();
	await expect(page.locator("textarea").first()).toBeFocused();
});

test("a project chat stays in step in the date list and under Projects", async ({
	page,
	db,
	session,
}) => {
	await seedProjectChats(db, session.sessionId);
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	const nav = page.locator("nav.app-sidebar");
	const list = nav.getByTestId("sidebar-list");
	await nav.getByRole("button", { name: "Expand Projects" }).click();
	await nav.getByRole("button", { name: "Expand Budget" }).click();
	// A row under Projects is one outside the date list.
	const rows = (title: string) => nav.locator("div.group").filter({ hasText: title });
	await expect(rows("Travel costs")).toHaveCount(2);

	// Renamed under Projects (which sits above the list): the list follows.
	await rows("Travel costs").first().getByRole("link").dblclick();
	const box = nav.locator("div.group input");
	await box.fill("Train fares");
	await box.press("Enter");
	await expect(list.locator("div.group", { hasText: "Train fares" })).toBeVisible();
	await expect(rows("Train fares")).toHaveCount(2);

	const remove = async (row: Locator) => {
		await row.hover();
		await row.getByRole("button", { name: "Chat actions" }).click();
		await page.getByRole("menuitem", { name: "Delete" }).click();
		await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
	};
	// Deleted from the list: its row under Projects goes too.
	await remove(list.locator("div.group", { hasText: "Hotel bookings" }));
	await expect(rows("Hotel bookings")).toHaveCount(0);
	// Deleted under Projects: the list follows.
	await remove(rows("Train fares").first());
	await expect(rows("Train fares")).toHaveCount(0);

	// The project goes with its chats: they leave the list.
	await nav.getByRole("button", { name: "Manage Budget" }).click();
	await page.getByRole("menuitem", { name: "Delete" }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
	await expect(rows("Office rent")).toHaveCount(0);
});

test.describe("on a touch screen wide enough for the sidebar", () => {
	test.use({ hasTouch: true, isMobile: true, viewport: { width: 1024, height: 800 } });

	test("the menu of a badged row stays a full-size target", async ({ page, db, session }) => {
		await seedProjectChats(db, session.sessionId);
		await page.goto(`${E2E_APP_BASE}/`);
		await waitForHydration(page);
		const row = page
			.locator("nav.app-sidebar")
			.getByTestId("sidebar-list")
			.locator("div.group", { hasText: "Travel costs" });
		await expect(row.getByTestId("conv-project")).toBeVisible();
		const menu = row.getByRole("button", { name: "Chat actions" });
		await expect(menu).toHaveCSS("opacity", "1");
		expect((await menu.boundingBox())?.width).toBeGreaterThanOrEqual(24);
	});
});

test("a session's row has its menu, on a phone and with a mouse", async ({
	page,
	db,
	session,
	browser,
}) => {
	await stubCodeStatus(page);
	await openShop(page, db, session);
	await seedConversation(db, session.sessionId, {
		title: "Travel costs",
		raw: { userId: (await db.collection("users").findOne({}))?._id },
	});

	// Desktop: the button shows on hover, and takes no room until then.
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	const desktop = page.locator("nav.app-sidebar").getByTestId("session-list-item").first();
	const hidden = desktop.getByRole("button", { name: "Session actions" });
	await expect(hidden).toHaveCSS("opacity", "0", { timeout: 30_000 });
	await desktop.hover();
	await expect(hidden).toHaveCSS("opacity", "1");
	await hidden.click();
	await expect(page.getByRole("menuitem", { name: "Delete" })).toBeVisible();
	await expect(page).toHaveURL(new RegExp(`${E2E_APP_BASE}/$`));

	// Phone: always there, a chat row's size and column.
	const phone = await phonePage(browser, page);
	await phone.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(phone);
	await phone.getByRole("button", { name: "Open menu" }).click();
	const list = phone.getByTestId("sidebar-list").filter({ visible: true });
	const row = list.getByTestId("session-list-item").first();
	const menu = row.getByRole("button", { name: "Session actions" });
	await expect(menu).toHaveCSS("opacity", "1", { timeout: 30_000 });
	const chatMenu = list
		.locator("div.group", { hasText: "Travel costs" })
		.getByRole("button", { name: "Chat actions" });
	// The drawer slides in: read both in one poll.
	await expect
		.poll(async () => {
			const [own, chat] = await Promise.all([menu.boundingBox(), chatMenu.boundingBox()]);
			return own && chat ? [own.x - chat.x, own.width - chat.width] : null;
		})
		.toEqual([0, 0]);
	// The layout width: a box read while the drawer still slides is off by a rounding error.
	expect(await menu.evaluate((el: HTMLElement) => el.offsetWidth)).toBeGreaterThanOrEqual(24);
	expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
	await menu.tap();
	await phone.getByRole("menuitem", { name: "Delete" }).tap();
	await expect(phone.getByRole("heading", { name: "Delete session" })).toBeVisible();
	await expect(phone.getByRole("dialog")).toHaveCount(1);
	await expect(phone).toHaveURL(new RegExp(`${E2E_APP_BASE}/$`));
	await phone.context().close();
});
