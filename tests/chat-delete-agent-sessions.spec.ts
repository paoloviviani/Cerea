/**
 * A chat owns the coding-agent session it started, against the fake machine: deleting the chat
 * deletes the session unless the box is ticked, and archiving puts it away until the chat is
 * unarchived.
 */
import { ObjectId } from "mongodb";
import type { Db } from "mongodb";
import type { Page } from "playwright/test";
import {
	test,
	expect,
	E2E_APP_BASE,
	openComputers,
	stubCodeStatus,
	waitForHydration,
} from "./fixtures";
import { openShop } from "../scripts/docs-screenshots/common";

const SESSION = "ses-valid";
const TITLE = "Validate input";

/** A chat that owns one of the computer's idle sessions. */
async function ownedSession(
	page: Page,
	db: Db,
	session: { sessionId: string },
	seedConversation: (input: object) => Promise<ObjectId>
) {
	await stubCodeStatus(page);
	const shop = await openShop(page, db, session as never);
	const user = await db.collection("users").findOne({});
	const chat = await seedConversation({ title: "Coupon fix", raw: { userId: user?._id } });
	await db.collection("agentSessionChats").insertOne({
		userId: user?._id,
		deviceId: shop.deviceId,
		sessionId: SESSION,
		conversationId: chat,
		startedIn: chat,
		title: TITLE,
		machine: "ada-workstation",
		workspaceId: "ws-shop",
		workspace: "shop-api",
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	return { shop, there: () => shop.fake.model.sessions.some((s) => s.id === SESSION) };
}

const chatRow = (page: Page) => page.locator("div.group", { hasText: "Coupon fix" }).first();

async function chatAction(page: Page, action: string) {
	const row = chatRow(page);
	await row.hover();
	await row.getByRole("button", { name: "Chat actions" }).click();
	await page.getByRole("menuitem", { name: action }).click();
}

for (const keep of [false, true]) {
	test(`a deleted chat's session is ${keep ? "kept with the box ticked" : "deleted with it"}`, async ({
		page,
		db,
		session,
		seedConversation,
	}) => {
		const { there } = await ownedSession(page, db, session, seedConversation);
		expect(there()).toBe(true);

		await page.goto(`${E2E_APP_BASE}/`);
		await waitForHydration(page);
		await chatAction(page, "Delete");

		const dialog = page.getByRole("dialog");
		await expect(dialog.getByTestId("started-sessions-list")).toContainText(TITLE, {
			timeout: 30_000,
		});
		const box = dialog.getByRole("checkbox", { name: "Keep this session" });
		await expect(box).not.toBeChecked();
		if (keep) await box.check();
		await dialog.getByRole("button", { name: "Delete" }).click();

		await expect(dialog).toHaveCount(0);
		await expect
			.poll(() => db.collection("conversations").countDocuments({ title: "Coupon fix" }))
			.toBe(0);
		await expect.poll(there).toBe(keep);
		await expect.poll(() => db.collection("agentSessionRemovals").countDocuments()).toBe(0);
		if (keep) {
			const row = await db.collection("agentSessionChats").findOne({ sessionId: SESSION });
			expect(row?.startedIn).toBeNull();
		}
	});
}

test("archiving a chat puts its session away and unarchiving brings it back", async ({
	page,
	db,
	session,
	seedConversation,
}) => {
	const { shop, there } = await ownedSession(page, db, session, seedConversation);
	// The sidebar lists a workspace's most recent sessions only.
	const owned = shop.fake.model.sessions.find((s) => s.id === SESSION);
	if (owned) owned.updatedAt = new Date().toISOString();

	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	await openComputers(page);
	const workspace = page.locator("nav.app-sidebar").getByText("shop-api").first();
	await expect(workspace).toBeVisible({ timeout: 30_000 });
	const inTree = page.locator("nav.app-sidebar").getByText(TITLE, { exact: true });
	await expect(inTree.first()).toBeVisible({ timeout: 30_000 });

	await chatAction(page, "Archive");
	await expect(page.getByText("Chat archived.")).toBeVisible();
	await expect(inTree).toHaveCount(0);
	expect(there()).toBe(true);

	await page.goto(`${E2E_APP_BASE}/chats?tab=archived`);
	await page.getByRole("button", { name: "Actions for Coupon fix" }).click();
	await page.getByRole("menuitem", { name: "Unarchive" }).click();
	await expect(page.getByText("Chat unarchived.")).toBeVisible();
	await openComputers(page);
	await expect(inTree.first()).toBeVisible({ timeout: 30_000 });
});
