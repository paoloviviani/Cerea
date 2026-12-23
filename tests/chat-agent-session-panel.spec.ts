/**
 * A chat's coding-agent session, answered on its card and followed in the chat's side panel,
 * against the fake machine: the real server, forwarder and stream bridge, at desktop and phone
 * width.
 */
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, stubCodeStatus } from "./fixtures";
import { openShop } from "../scripts/docs-screenshots/common";

for (const { name, viewport } of [
	{ name: "desktop", viewport: { width: 1280, height: 800 } },
	{ name: "phone", viewport: { width: 390, height: 844 } },
]) {
	test(`approve on the card, follow in the side panel and write to the agent (${name})`, async ({
		page,
		db,
		session,
		seedConversation,
	}) => {
		await stubCodeStatus(page);
		const shop = await openShop(page, db, session);
		const prompts: string[] = [];
		const replies: string[] = [];
		shop.fake.onOp<{ requestId: string }>("permission.reply", ({ requestId }) => {
			replies.push(requestId);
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
		shop.fake.onOp("session.prompt", (args) => {
			prompts.push(JSON.stringify(args));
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

		await page.setViewportSize(viewport);
		const chatUrl = `${E2E_APP_BASE}/conversation/${conversationId}`;
		await page.goto(chatUrl);

		// The card carries the buttons; above the box only one thin line.
		const card = page.getByTestId("agent-session-card");
		const line = page.getByTestId("agent-needs-line");
		await expect(card.getByRole("button", { name: "Allow once" })).toBeVisible({
			timeout: 30_000,
		});
		await expect(line).toContainText("Fix coupon rounding needs you");
		await expect(page.getByTestId("needs-you-pinned")).toHaveCount(0);
		expect((await line.boundingBox())?.height).toBeLessThanOrEqual(36);

		await card.getByRole("button", { name: "Allow once" }).click();
		await expect.poll(() => replies, { timeout: 30_000 }).toEqual(["perm-edit"]);
		await expect(card.getByRole("button", { name: "Allow once" })).toHaveCount(0);
		await expect(line).toHaveCount(0);

		// Follow it beside the chat and write to it.
		await card.getByRole("button", { name: "Follow Fix coupon rounding here" }).click();
		const pane = page.getByTestId("agent-session-pane");
		await expect(pane.getByText("SAVE10 coupon takes 10 euro")).toBeVisible({ timeout: 30_000 });
		// The permission step and its shield sit on one row, whole, in the narrow column.
		const step = (await pane.getByTestId("permission-mode").boundingBox()) ?? undefined;
		const shield = (await pane.getByTestId("permission-details").boundingBox()) ?? undefined;
		const column = (await pane.boundingBox()) ?? undefined;
		expect(step && shield && column).toBeTruthy();
		if (step && shield && column) {
			expect(Math.abs(step.y + step.height / 2 - (shield.y + shield.height / 2))).toBeLessThan(4);
			expect(shield.x + shield.width).toBeLessThanOrEqual(column.x + column.width);
			const send = await pane.locator('button[type="submit"]').boundingBox();
			if (name === "phone" && send) expect(shield.x + shield.width).toBeLessThanOrEqual(send.x);
		}
		await page.screenshot({ path: `/tmp/pane-${name}.png` });
		await sendFromPane(page, "Also add a test for it");
		await expect.poll(() => prompts.join(), { timeout: 30_000 }).toContain("Also add a test");
		expect(page.url()).toContain(`/conversation/${conversationId}`);

		if (name === "phone") {
			// The phone's own Back returns to the chat.
			await page.goBack();
		} else {
			await page.getByRole("button", { name: "Close Agent session" }).click();
		}
		await expect(pane).toHaveCount(0);
		await expect(page).toHaveURL(new RegExp(`/conversation/${conversationId}`));
		await expect(card).toBeVisible();
	});
}

async function sendFromPane(page: Page, text: string) {
	const pane = page.getByTestId("agent-session-pane");
	const box = pane.getByRole("combobox");
	await box.fill(text);
	await pane.locator('button[type="submit"]').click();
}
