/**
 * The sidebar's one list, against the fake machine: a chat whose agent session waits says "Needs
 * you", opening it lands on the session, answering clears the mark; a session no chat started has
 * its own row; Computers starts closed and stays open after a reload.
 */
import { ObjectId } from "mongodb";
import { test, expect, E2E_APP_BASE, openComputers, stubCodeStatus } from "./fixtures";
import { openShop } from "../scripts/docs-screenshots/common";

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
	// What `agent_start` records: the chat that started the session.
	await db.collection("agentSessionChats").insertOne({
		_id: new ObjectId(),
		userId: user?._id,
		deviceId: shop.deviceId,
		sessionId: shop.waiting,
		conversationId: new ObjectId(conversationId),
		title: "Fix coupon rounding",
		machine: "ada-workstation",
		workspaceId: "ws-shop",
		workspace: "shop-api",
		createdAt: new Date(),
		updatedAt: new Date(),
	});

	// Pairing opened the Computers branch: forget it, to see the list as a new user does.
	await page.evaluate(() => localStorage.removeItem("nav.computers.open"));
	await page.goto(`${E2E_APP_BASE}/`);
	const list = page.getByTestId("sidebar-list");
	const chatRow = list.locator("div.group", { hasText: "Coupon fix" });
	await expect(chatRow.getByTestId("session-mark")).toHaveText("Needs you", { timeout: 30_000 });
	// The chat's session is not listed; the others have rows of their own.
	const sessionRows = list.getByTestId("session-list-row");
	await expect(sessionRows.filter({ hasText: "Check cart totals" })).toBeVisible();
	await expect(sessionRows.filter({ hasText: "Fix coupon rounding" })).toHaveCount(0);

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
	await page.waitForLoadState("networkidle");
	await page.evaluate(() => ((window as { kept?: boolean }).kept = true));
	await page.getByRole("button", { name: /Tools sections:/ }).click();
	await page.getByRole("link", { name: "Transcription" }).click();
	await expect(page).toHaveURL(/\/tools\/transcription$/);
	// A full load would follow the address change at once; give it time to happen.
	await page.waitForTimeout(1500);
	expect(await page.evaluate(() => (window as { kept?: boolean }).kept)).toBe(true);
});
