/**
 * ADR 0172: a message sent while a reply runs waits above the box and goes when the reply ends,
 * with the page open or not. Stop puts it back instead. A reply working with tools reads it at its
 * next step: that reply ends there and a new one carries on.
 */
import { test, expect, waitForHydration, E2E_APP_BASE, MOCK_MCP_URL } from "./fixtures.ts";
import type { Page } from "playwright/test";
import { randomUUID } from "node:crypto";
import { ObjectId, type Db } from "mongodb";
import { seedUser } from "./machineHarness.ts";

const HELD = { content: ["First", " reply", "."], chunkDelayMs: 5, hold: true };

const composer = (page: Page) => page.getByPlaceholder("Ask anything");
const waiting = (page: Page) => page.getByTestId("queued-message");
const thread = (page: Page) => page.getByLabel("Chat messages");

async function send(page: Page, text: string) {
	await composer(page).fill(text);
	await page.getByRole("button", { name: "Send message" }).click();
}

/** A new chat whose first reply does not end until released. */
async function startHeld(page: Page): Promise<string> {
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	await send(page, "first question");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	await expect(page.getByRole("button", { name: "Stop generating" })).toBeVisible();
	return page.url().split("/").pop() ?? "";
}

test("a message sent during a reply waits, can be edited or cancelled, then goes", async ({
	page,
	mockOpenAI,
}) => {
	await mockOpenAI.setDefaultScenario(HELD);
	await startHeld(page);

	await page
		.locator('input[type="file"]')
		.first()
		.setInputFiles({
			name: "notes.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("some notes"),
		});
	await send(page, "second thought");
	await expect(waiting(page)).toContainText("second thought");
	await expect(composer(page)).toHaveValue("");

	await page.getByRole("button", { name: "Edit this message" }).click();
	await expect(composer(page)).toHaveValue("second thought");
	await expect(waiting(page)).toHaveCount(0);
	// Its file is back with it.
	await expect(page.getByText("notes.txt")).toBeVisible();

	await send(page, "second thought, edited");
	await expect(waiting(page)).toHaveCount(1);
	await send(page, "never mind this");
	await expect(waiting(page)).toHaveCount(2);
	await page.getByRole("button", { name: "Cancel this message" }).nth(1).click();
	await expect(waiting(page)).toHaveCount(1);

	await mockOpenAI.release();

	// Live, without a reload: the line goes and the message is in the thread once.
	await expect(thread(page).getByText("second thought, edited")).toHaveCount(1);
	await expect(waiting(page)).toHaveCount(0);
	await expect(page.locator('[data-message-role="assistant"]')).toHaveCount(2);
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
		"First reply."
	);
	await expect(thread(page).getByText("never mind this")).toHaveCount(0);
});

test("a waiting message is sent with the page closed", async ({ page, mockOpenAI, db }) => {
	await mockOpenAI.setDefaultScenario(HELD);
	const id = await startHeld(page);
	await send(page, "after you are done");
	await expect(waiting(page).getByRole("button", { name: "Cancel this message" })).toBeEnabled();

	await page.goto("about:blank");
	await mockOpenAI.release();

	await expect
		.poll(async () => {
			const chat = await db.collection("conversations").findOne({ _id: new ObjectId(id) });
			return chat?.messages.filter((m: { content: string }) => m.content === "after you are done")
				.length;
		})
		.toBe(1);
	await page.goto(`${E2E_APP_BASE}/conversation/${id}`);
	await expect(thread(page).getByText("after you are done")).toBeVisible();
	await expect(waiting(page)).toHaveCount(0);
});

test("Stop puts a waiting message back in the box", async ({ page, mockOpenAI }) => {
	await mockOpenAI.setDefaultScenario(HELD);
	await startHeld(page);
	await send(page, "not yet");
	await expect(waiting(page).getByRole("button", { name: "Cancel this message" })).toBeEnabled();

	await page.getByRole("button", { name: "Stop generating" }).click();

	await expect(composer(page)).toHaveValue("not yet");
	await expect(waiting(page)).toHaveCount(0);
	await expect(thread(page).getByText("not yet")).toHaveCount(0);
	await mockOpenAI.release();
});

test("Stop and send ends the reply and sends at once", async ({ page, mockOpenAI }) => {
	await mockOpenAI.setDefaultScenario(HELD);
	await startHeld(page);

	await composer(page).fill("do this instead");
	await page.getByRole("button", { name: "More ways to send" }).click();
	await mockOpenAI.setDefaultScenario({ content: ["Instead", " then", "."], chunkDelayMs: 5 });
	await page.getByRole("menuitem", { name: "Stop and send" }).click();

	await expect(thread(page).getByText("do this instead")).toHaveCount(1);
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
		"Instead then."
	);
	await expect(composer(page)).toHaveValue("");
});

/** A signed-in user with the mock server's `slow` tool loaded in every chat, never asking. */
async function seedSlowTool(db: Db, sessionId: string) {
	const userId = await seedUser(db, sessionId, `e2e-${randomUUID()}`);
	await db
		.collection("settings")
		.updateOne({ userId }, { $set: { toolApprovalPolicy: "always-allow" } });
	const id = new ObjectId();
	const at = new Date();
	await db.collection("mcpConnectors").insertOne({
		_id: id,
		userId: new ObjectId(),
		scope: "deployment",
		name: "Mock",
		url: MOCK_MCP_URL,
		auth: "none",
		probedAt: at,
		tools: [{ name: "slow", description: "Waits the given milliseconds, then returns the text." }],
		createdAt: at,
		updatedAt: at,
	});
	await db.collection("connectorModes").insertOne({
		_id: new ObjectId(),
		key: `connector:${id}`,
		mode: "on",
		alwaysLoaded: true,
		createdAt: at,
		updatedAt: at,
	});
}

test("a reply working with tools reads the message at its next step", async ({
	page,
	db,
	session,
	mockOpenAI,
}) => {
	await seedSlowTool(db, session.sessionId);
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{ id: "call_slow", name: "slow", arguments: JSON.stringify({ ms: 6_000, text: "SLOW" }) },
		],
		content: ["Carried on without it."],
		chunkDelayMs: 5,
		// Only a request that says the message came during the work gets this answer.
		routes: [
			{
				contains: "Sent while you were still working",
				scenario: { content: ["Carried", " on", " with it."], chunkDelayMs: 5 },
			},
		],
	});
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	await send(page, "do the slow thing");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	const replies = page.locator('[data-message-role="assistant"]');
	await expect(replies.first()).toContainText("slow", { ignoreCase: true });

	await send(page, "and use metric units");
	await expect(waiting(page)).toContainText("Read at the next step or after the reply");

	const onScreen = async () => {
		await expect(replies).toHaveCount(2, { timeout: 30_000 });
		await expect(replies.last()).toContainText("Carried on with it.");
		await expect(waiting(page)).toHaveCount(0);
		await expect(thread(page).getByText("Carried on without it.")).toHaveCount(0);
		await expect(thread(page).getByText("No output was generated")).toHaveCount(0);
		// The tool's row, then the message, then the new reply.
		const top = async (locator: ReturnType<typeof thread>) => (await locator.boundingBox())?.y ?? 0;
		const message = thread(page).getByText("and use metric units");
		await expect(message).toHaveCount(1);
		expect(await top(replies.first())).toBeLessThan(await top(message));
		expect(await top(message)).toBeLessThan(await top(replies.last()));
		await expect(replies.first()).toContainText("slow", { ignoreCase: true });
		await page.screenshot({ path: test.info().outputPath("steered.png") });
	};
	await onScreen();
	await page.reload();
	await waitForHydration(page);
	await onScreen();
});

/** Keeps the page's messages from reaching the server until let go. */
async function holdAdds(page: Page) {
	let letGo = () => {};
	const gate = new Promise<void>((resolve) => (letGo = resolve));
	await page.route("**/waiting-messages", async (route) => {
		if (route.request().method() === "POST") await gate;
		await route.continue().catch(() => {});
	});
	return () => letGo();
}

test("a reload keeps the text the server does not have yet", async ({ page, mockOpenAI }) => {
	await mockOpenAI.setDefaultScenario(HELD);
	await startHeld(page);
	await holdAdds(page);
	await send(page, "not there yet");
	await expect(waiting(page)).toContainText("not there yet");

	// Not `page.reload()`: the fixtures' wait for hydration after it empties the box.
	await page.evaluate(() => location.reload());

	await expect(composer(page)).toHaveValue("not there yet");
	await mockOpenAI.release();
});

test("Enter after the reply ended goes behind what still waits", async ({ page, mockOpenAI }) => {
	await mockOpenAI.setDefaultScenario(HELD);
	await startHeld(page);
	const letGo = await holdAdds(page);
	await send(page, "written first");
	await mockOpenAI.setDefaultScenario({ content: ["Next", " reply", "."], chunkDelayMs: 5 });
	await mockOpenAI.release();
	await expect(page.getByRole("button", { name: "Stop generating" })).toHaveCount(0);

	await composer(page).fill("written second");
	await composer(page).press("Enter");
	await expect(waiting(page)).toHaveCount(2);
	letGo();

	await expect(waiting(page)).toHaveCount(0);
	const sent = page.locator('[data-message-type="user"]');
	await expect(sent).toHaveCount(3);
	await expect(sent.nth(1)).toContainText("written first");
	await expect(sent.nth(2)).toContainText("written second");
});
