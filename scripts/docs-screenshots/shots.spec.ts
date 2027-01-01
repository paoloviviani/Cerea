/**
 * Screenshots for the user docs (docs/assets), taken from the real app with fake data: the hermetic
 * e2e stack (mock gateway, fake machine), a user called Ada, example.org addresses, nothing real.
 * How to run it: docs/dev/ui-screenshots.md. PNGs land in $SHOTS_OUT; finish.py turns them into
 * the WebP files the docs use.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { ObjectId, type Db } from "mongodb";
import type { BrowserContext, Frame, Page } from "playwright/test";
import {
	test,
	expect,
	E2E_APP_BASE,
	E2E_DB_NAME,
	E2E_MONGO_URL,
	MOCK_OIDC_ISSUER,
	MOCK_OPENAI_BASE_URL,
	SESSION_COOKIE_NAME,
	seedSettings,
	waitForHydration,
	sessionIdFromSecret,
	type TestSession,
} from "../../tests/fixtures.ts";
import { stopTree } from "../../tests/e2eProc.ts";
import type { UsageReport } from "../../src/lib/types/UsageReport.ts";
import { BROWSER_EXTENSION_ID } from "../../src/lib/types/browserExtension.ts";
import { launchBrowser } from "../../extension/test/e2e/harness.mjs";
import { seedUser } from "../../tests/machineHarness.ts";
import { emptyModel } from "../../tests/fake-machine.ts";
import {
	codeRunUpdates,
	finalAnswer,
	seedStoredFile,
	setUpdates,
} from "../../tests/fileCardSeed.ts";
import {
	TITLES,
	signInAda,
	seedChats,
	useModel,
	send,
	retitle,
	docChat,
	connectFake,
	confirmPairing,
	shopModel,
	sessionRow,
	text,
	MIN,
	afternoonZone,
	openShop,
	openWaiting,
	phonePage,
} from "./common.ts";

const OUT = process.env.SHOTS_OUT ?? "/var/tmp/shots-tmp/out";
mkdirSync(OUT, { recursive: true });
const ONLY = process.env.SHOTS_ONLY; // a regexp on the test title

const DESKTOP = { width: 1280, height: 800 };
test.use({
	viewport: DESKTOP,
	deviceScaleFactor: 1.25,
	timezoneId: afternoonZone(),
	locale: "en-GB",
});
// eslint-disable-next-line no-empty-pattern
test.beforeEach(({}, info) => {
	if (ONLY && !new RegExp(ONLY).test(info.title)) test.skip();
});

async function shoot(page: Page, name: string, css = false) {
	await page.waitForTimeout(700);
	await page.screenshot({ path: `${OUT}/${name}.png`, ...(css ? { scale: "css" as const } : {}) });
}

for (const scheme of ["light", "dark"] as const) {
	test(`home chat ${scheme}`, async ({ page, db, session, mockOpenAI }) => {
		await page.setViewportSize({ width: 1440, height: 960 });
		await page.emulateMedia({ colorScheme: scheme });
		const userId = await signInAda(db, session);
		await docChat(page, db, userId, mockOpenAI);
		await page.mouse.move(700, 600);
		await shoot(page, `cerea-chat-${scheme}`, true);
	});
}

test("chat new chat", async ({ page, db, session }) => {
	await signInAda(db, session, TITLES);
	await page.goto(`${E2E_APP_BASE}/`);
	// The new chat screen: the logo and the product name above the composer, with the starter chips.
	await expect(page.getByText("Draft a document")).toBeVisible();
	await shoot(page, "chat-new-chat");
});

test("chat artifact table", async ({ page, db, session, mockOpenAI }) => {
	const userId = await signInAda(db, session, TITLES);
	await useModel(db, userId, "test-org/artifact-tool");
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: "call_table",
				name: "artifact",
				arguments: JSON.stringify({
					command: "create",
					identifier: "note-apps",
					type: "table",
					title: "Comparison of note-taking apps",
					content:
						"App,Price,Best for\nObsidian,Free,Personal notes\nNotion,Free tier,Team wikis\nLogseq,Free,Research outlines\n",
				}),
			},
		],
		content: [
			"I've created a table artifact named **note-apps** that compares Obsidian, Notion and Logseq on price and best use case. You can view, sort and download it from the artifact panel.",
		],
		chunkDelayMs: 5,
	});
	await page.goto(`${E2E_APP_BASE}/`);
	await send(
		page,
		"Make a table artifact comparing three note-taking apps (Obsidian, Notion, Logseq) across price, offline support and best use case. Put the table in an artifact."
	);
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	await expect(page.getByTestId("table-grid")).toBeVisible({ timeout: 30_000 });
	await expect(page.getByText("I've created a table artifact")).toBeVisible({ timeout: 30_000 });
	await retitle(db, page, "Compare note-taking apps");
	await page.goto(`${page.url().split("?")[0]}?artifact=note-apps`);
	await expect(page.getByTestId("table-grid")).toBeVisible({ timeout: 30_000 });
	await shoot(page, "chat-artifact-table");
});

test("chat web search", async ({ page, db, session }) => {
	const userId = await signInAda(db, session, TITLES);
	const call = { name: "web_search", parameters: { query: "SvelteKit latest stable release" } };
	const ids = [randomUUID(), randomUUID(), randomUUID()];
	const now = new Date();
	await db.collection("conversations").insertOne({
		userId,
		model: "test-org/test-model",
		title: "SvelteKit latest stable release",
		rootMessageId: ids[0],
		messages: [
			{
				id: ids[0],
				from: "system",
				content: "",
				ancestors: [],
				children: [ids[1]],
				createdAt: now,
				updatedAt: now,
			},
			{
				id: ids[1],
				from: "user",
				content:
					"What is the latest stable release of SvelteKit? Search the web and answer in two sentences with a source.",
				ancestors: [ids[0]],
				children: [ids[2]],
				createdAt: now,
				updatedAt: now,
			},
			{
				id: ids[2],
				from: "assistant",
				content:
					"The current stable release of SvelteKit is **v2.70.3**, which was published on npm just a few days ago. 【https://www.npmjs.com/package/@sveltejs/kit】",
				ancestors: [ids[0], ids[1]],
				children: [],
				createdAt: now,
				updatedAt: now,
				updates: [
					{ type: "tool", subtype: "call", uuid: "t1", call },
					{
						type: "tool",
						subtype: "result",
						uuid: "t1",
						result: {
							status: "success",
							call,
							outputs: [{ text: "@sveltejs/kit 2.70.3 - npmjs.com" }],
						},
					},
					{
						type: "finalAnswer",
						text: "The current stable release of SvelteKit is **v2.70.3**, which was published on npm just a few days ago. 【https://www.npmjs.com/package/@sveltejs/kit】",
						interrupted: false,
					},
				],
			},
		],
		createdAt: now,
		updatedAt: now,
	} as never);
	const conv = await db
		.collection("conversations")
		.findOne({ title: "SvelteKit latest stable release" });
	await page.goto(`${E2E_APP_BASE}/conversation/${conv?._id}`);
	await expect(page.getByText("v2.70.3")).toBeVisible();
	await shoot(page, "chat-web-search");
});

test.describe("in Rome", () => {
	// The times of the schedules are shown in the browser's time zone.
	test.use({ timezoneId: "Europe/Rome" });

	test("schedules", async ({ page, db, session }) => {
		const userId = await signInAda(db, session, TITLES);
		const fake = await connectFake("ada-workstation", "ada-sub", emptyModel());
		try {
			await confirmPairing(page, "ada-workstation");
			const device = await db.collection("codeDevices").findOne({ userId });
			// Tomorrow at h:00 in Rome (UTC+1 in winter).
			const next = (days: number, h: number) => {
				const now = new Date();
				return new Date(
					Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days, h - 1)
				);
			};
			/** The first weekday from tomorrow on, as days from today. */
			const weekday = [1, 2, 3].find((days) => ![0, 6].includes(next(days, 8).getUTCDay())) ?? 1;
			const common = {
				userId,
				timezone: "Europe/Rome",
				anchorAt: new Date(),
				enabled: true,
				consecutiveFailures: 0,
				firedCount: 0,
				createdAt: new Date(),
				updatedAt: new Date(),
			};
			await db.collection("schedules").insertMany([
				{
					...common,
					kind: "agent",
					name: "Daily test run",
					target: {
						deviceId: String(device?._id),
						workspaceId: "ws-shop",
						sessionMode: "new",
						permissionMode: "ask",
						labels: { machine: "ada-workstation", workspace: "shop-api" },
					},
					prompt: "Run the tests and summarise any failures.",
					recurrence: { type: "daily", at: "09:00" },
					nextRunAt: next(1, 9),
				},
				{
					...common,
					kind: "chat",
					name: "Morning digest",
					target: { mode: "new" },
					prompt: "Summarise yesterday's news about our product.",
					recurrence: { type: "weekdays", at: "08:00" },
					nextRunAt: next(weekday, 8),
				},
			] as never);
			await page.goto(`${E2E_APP_BASE}/schedules`);
			await expect(page.getByText("Daily test run")).toBeVisible();
			await expect(page.getByText("Morning digest")).toBeVisible();
			await shoot(page, "schedules");
		} finally {
			fake.close();
		}
	});
});

// ── agents ───────────────────────────────────────────────────────────────────

for (const scheme of ["light", "dark"] as const) {
	test(`agents session waiting ${scheme}`, async ({ page, db, session }) => {
		await page.emulateMedia({ colorScheme: scheme });
		const { fake, deviceId, waiting } = await openShop(page, db, session);
		try {
			await openWaiting(page, `${E2E_APP_BASE}/code?device=${deviceId}&agent=${waiting}`);
			await shoot(page, `agents-session-waiting${scheme === "dark" ? "-dark" : ""}`);
		} finally {
			fake.close();
		}
	});
}

test("agents phone", async ({ browser, db, session, page }) => {
	const { fake, deviceId, waiting } = await openShop(page, db, session);
	try {
		const phone = await phonePage(browser, page);
		await openWaiting(phone, `${E2E_APP_BASE}/code?device=${deviceId}&agent=${waiting}`);
		await shoot(phone, "agents-phone");
		await phone.context().close();
	} finally {
		fake.close();
	}
});

test("agents pair dialog", async ({ page, db, session }) => {
	const userId = await seedUser(db, session.sessionId, "ada-sub");
	await db
		.collection("users")
		.updateOne({ _id: userId }, { $set: { name: "Ada Lovelace", username: "ada.lovelace" } });
	const model = shopModel().model;
	const fake = await connectFake("ada-workstation", "ada-sub", model);
	try {
		await confirmPairing(page, "ada-workstation");
		await page.goto(`${E2E_APP_BASE}/code`);
		await page.getByRole("button", { name: /Pair/ }).first().click();
		await expect(page.getByRole("heading", { name: "Pair a computer" })).toBeVisible();
		await page.setViewportSize({ width: 1280, height: 1800 });
		// The stack answers on a loopback address; the docs show an example.org one, and a pairing
		// code that is plainly not a real one.
		await page.evaluate(() => {
			const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
			for (let n = walker.nextNode(); n; n = walker.nextNode()) {
				n.nodeValue = (n.nodeValue ?? "")
					.replace(/http:\/\/127\.0\.0\.1:\d+/g, "https://cerea.example.org")
					.replace(/cerea_pc_[\w-]+/g, "cerea_pc_example-code");
			}
		});
		// Just the dialog: a margin would show the page behind it.
		const box = await page.getByRole("dialog").boundingBox();
		if (!box) throw new Error("no dialog");
		await page.waitForTimeout(700);
		await page.screenshot({
			path: `${OUT}/agents-pair-dialog.png`,
			clip: { x: box.x, y: box.y, width: box.width, height: box.height },
		});
	} finally {
		fake.close();
	}
});

// ── new images ───────────────────────────────────────────────────────────────

test("agents workspace screen", async ({ page, db, session }) => {
	const { fake, deviceId } = await openShop(page, db, session);
	try {
		await page.goto(`${E2E_APP_BASE}/code?device=${deviceId}`);
		await page
			.getByRole("link", { name: /^shop-api/ })
			.first()
			.click();
		await expect(
			page.getByTestId("workspace-screen").getByTestId("workspace-new-session")
		).toBeVisible({ timeout: 30_000 });
		await shoot(page, "agents-workspace-screen");
	} finally {
		fake.close();
	}
});

test("computers page", async ({ page, db, session }) => {
	const { fake } = await openShop(page, db, session);
	const laptop = emptyModel();
	laptop.workspaces = [
		{
			id: "ws-notes",
			name: "field-notes",
			path: "/Users/ada/field-notes",
			createdAt: new Date(Date.now() - 9 * 24 * 3600e3).toISOString(),
			isGitRepo: true,
			branch: "main",
		},
	];
	laptop.sessions = [
		sessionRow("ses-index", "ws-notes", "Build the search index", 35, 0),
		sessionRow("ses-typos", "ws-notes", "Fix typos in chapter 2", 300, 0),
	];
	const second = await connectFake(
		"ada-laptop",
		"ada-sub",
		laptop,
		undefined,
		undefined,
		undefined,
		[{ engine: "opencode", default: true }, { engine: "vibe" }]
	);
	try {
		await confirmPairing(page, "ada-laptop");
		await page.setViewportSize({ width: 1280, height: 1000 });
		await page.goto(`${E2E_APP_BASE}/code`);
		await expect(page.getByRole("heading", { name: "Computers", exact: true })).toBeVisible();
		await expect(page.getByText("All 8 sessions")).toBeVisible({ timeout: 30_000 });
		await expect(page.getByTestId("agents-start-waiting").getByText("Needs you")).toHaveCount(4);
		await expect(page.getByText("field-notes").nth(1)).toBeVisible({ timeout: 30_000 });
		await expect(page.getByTestId("computer-agents-block")).toContainText("Mistral Vibe");
		await shoot(page, "computers-page");
	} finally {
		second.close();
		fake.close();
	}
});

test("follow a session from a chat", async ({ page, db, session, seedConversation }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const shop = await openShop(page, db, session);
	try {
		const user = await db.collection("users").findOne({ username: "ada.lovelace" });
		const answer =
			"I started a session on ada-workstation to fix the coupon. I will tell you what changed when it is done.";
		const id = await seedConversation({
			title: "Coupon takes too much off",
			raw: { userId: user?._id },
			messages: [
				{ from: "system", content: "" },
				{
					from: "user",
					content:
						"SAVE10 takes 10 euro off instead of 10 percent. Ask an agent to fix it in shop-api and run the tests.",
				},
				{
					from: "assistant",
					content: answer,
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
							finalAnswer(answer),
						],
					},
				},
			],
		});
		await db.collection("agentSessionChats").insertOne({
			_id: new ObjectId(),
			userId: user?._id,
			deviceId: shop.deviceId,
			sessionId: shop.waiting,
			conversationId: new ObjectId(id),
			startedIn: new ObjectId(id),
			title: "Fix coupon rounding",
			machine: "ada-workstation",
			workspaceId: "ws-shop",
			workspace: "shop-api",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await page.goto(`${E2E_APP_BASE}/conversation/${id}`);
		const chatRow = page
			.getByTestId("sidebar-list")
			.locator("div.group", { hasText: "Coupon takes too much off" });
		await expect(chatRow.getByTestId("session-mark")).toHaveText("Needs you", { timeout: 30_000 });
		const card = page.getByTestId("agent-session-card");
		await card
			.getByRole("button", { name: "Follow Fix coupon rounding here" })
			.click({ timeout: 30_000 });
		const pane = page.getByTestId("agent-session-pane");
		await expect(pane.getByRole("button", { name: "Allow once" })).toBeVisible({
			timeout: 30_000,
		});
		await expect(pane.getByText("Model: ")).toBeVisible();
		await shoot(page, "chat-follow-session", true);
	} finally {
		shop.fake.close();
	}
});

/** A chat of several short turns, for the message rail. */
const RAIL_TURNS: Array<[string, string]> = [
	[
		"We have 30 people for two training days in October. What should we plan first?",
		"Start with the three things that fix the rest:\n\n1. **The dates**, two weekdays next to each other.\n2. **The room**, for 30 people, with a projector.\n3. **The trainers**, who need the dates to confirm.",
	],
	[
		"What does a room for 30 usually need?",
		"- Tables that can be moved into groups of five\n- A projector and a second screen or a flip chart\n- A step-free entrance\n- A corner for coffee, so that breaks stay short",
	],
	[
		"Draft an agenda for the first day.",
		"| Time | Session |\n| --- | --- |\n| 09:00 | Welcome and introductions |\n| 09:45 | How the programme works |\n| 11:15 | Practice in groups of five |\n| 14:00 | Safety and first aid |\n| 16:00 | Questions and close |",
	],
	[
		"And the second day?",
		"The second day is hands-on:\n\n- **Morning:** two rounds of supervised shifts\n- **Midday:** lunch with the current volunteers\n- **Afternoon:** each group presents one thing it would change",
	],
	[
		"How much should we set aside for lunch and coffee?",
		"For 30 people over two days, about **900 euro**: 12 euro a head for lunch and 3 euro for coffee, each day. Ask the venue first, as some include coffee in the price of the room.",
	],
	[
		"Write a short invitation I can send to the volunteers.",
		"**Join us for two training days**\n\nWe are running two days of training for new and returning volunteers in October. Lunch and coffee are on us. Please reply by the end of September, and tell us about anything we should know, such as food you cannot eat.",
	],
];

test("chat rail", async ({ page, db, session, seedConversation }) => {
	const userId = await signInAda(db, session, TITLES);
	const id = await seedConversation({
		title: "Autumn training days",
		raw: { userId },
		messages: [
			{ from: "system", content: "" },
			...RAIL_TURNS.flatMap(([question, answer]) => [
				{ from: "user" as const, content: question },
				{
					from: "assistant" as const,
					content: answer,
					extra: { updates: [finalAnswer(answer)] },
				},
			]),
		],
	});
	await page.goto(`${E2E_APP_BASE}/conversation/${id}`);
	const ticks = page.getByTestId("chat-rail").getByRole("button");
	await expect(ticks).toHaveCount(RAIL_TURNS.length);
	await ticks.nth(2).hover();
	await expect(page.getByTestId("chat-rail-preview")).toContainText("Draft an agenda");
	await shoot(page, "chat-rail");
});

test("chat waiting message", async ({ page, db, session, mockOpenAI }) => {
	await signInAda(db, session, TITLES);
	const plan =
		"Here is a plan for the two days.\n\n**Day one** is about how the programme works: introductions, the rota and safety. Keep the afternoon for practice in groups of five.\n\n**Day two** is hands-on, with two rounds of supervised shifts in the morning and";
	// The rest of the reply takes longer than the picture.
	await mockOpenAI.setDefaultScenario({
		content: [plan, ...Array.from({ length: 20 }, () => " ")],
		chunkDelayMs: 1500,
	});
	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	await send(page, "Plan two training days for 30 new volunteers.");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	await expect(page.getByText("supervised shifts in the morning")).toBeVisible({ timeout: 30_000 });
	await send(page, "Lunch is at 12:30 on both days, so end the morning sessions before that.");
	await expect(page.getByTestId("queued-message")).toContainText("Lunch is at 12:30");
	await expect(page.getByRole("button", { name: "Edit this message" })).toBeEnabled();
	await shoot(page, "chat-waiting-message");
	await page.getByRole("button", { name: "Stop generating" }).click();
});

test("chat unseen link", async ({ page, db, session }) => {
	// Not example.org: addresses reserved for examples are never marked. Neither shows in the picture.
	const answer =
		"The library is open from 9:00 to 19:00 on weekdays, as [its page](https://site.org/hours) says. There is also a [guide to booking a room](https://site.org/rooms/booking-guide).";
	const chat = await chatWithReply(
		db,
		session,
		"Library opening hours",
		"When is the library open, and can I book a room there?",
		answer,
		[]
	);
	await db
		.collection("conversations")
		.updateOne(
			{ _id: chat.id },
			{ $set: { "messages.2.unseenLinks": ["https://site.org/rooms/booking-guide"] } }
		);
	await page.goto(`${E2E_APP_BASE}/conversation/${chat.id}`);
	const reply = page.locator('[data-message-role="assistant"]').last();
	await expect(reply.locator("[data-link-note]")).toBeVisible({ timeout: 30_000 });
	await shoot(page, "chat-unseen-link");
});

test("chat share dialog", async ({ page, db, session, mockOpenAI }) => {
	const userId = await signInAda(db, session, TITLES);
	await docChat(page, db, userId, mockOpenAI);
	await page.getByLabel("File panel", { exact: true }).getByTestId("share-link-button").click();
	const dialog = page.getByTestId("share-dialog");
	await expect(dialog.getByTestId("share-preview")).toBeVisible();
	await dialog.getByLabel("Anyone with the link").check();
	await expect(dialog.getByTestId("share-notice")).toBeVisible();
	await shoot(page, "chat-share-dialog");
});

test("workspace agents connectors", async ({ page, db, session }) => {
	const userId = await seedUser(db, session.sessionId, "ada-sub");
	await db
		.collection("users")
		.updateOne({ _id: userId }, { $set: { name: "Ada Lovelace", username: "ada.lovelace" } });
	await seedChats(db, userId, TITLES);
	const notes = (name: string, description: string) => ({
		name,
		description,
		tools: [{ name: "search", description: "Search", handler: () => "ok" }],
	});
	const fake = await connectFake("ada-workstation", "ada-sub", shopModel().model, {
		servers: [
			notes("notes", "Notes kept on this computer"),
			notes("calendar", "Your calendar, read only"),
		],
	});
	try {
		await confirmPairing(page, "ada-workstation");
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.goto(`${E2E_APP_BASE}/resources?tab=agents&topic=connectors`);
		const heading = page.getByRole("heading", { name: "Connectors for agents", level: 1 });
		await expect(heading).toBeAttached({ timeout: 30_000 });
		await expect(
			page.getByText("Apps on my computers may use these connectors too")
		).toBeAttached();
		await shoot(page, "workspace-agents-connectors");
	} finally {
		fake.close();
	}
});

// ── the screens the docs describe by name ────────────────────────────────────

/** `GET /api/v3/usage` as the Usage tab and the user menu read it (the mock gateway has no usage). */
async function sampleUsage(page: Page) {
	const report: UsageReport = {
		sections: [
			{
				title: "Quotas",
				entries: [
					{
						label: "Monthly allowance",
						used: 6.4,
						limit: 10,
						unit: "EUR",
						period: "per month",
						scope: "user",
					},
				],
			},
			{
				title: "Your spending",
				entries: [
					{ label: "Requests", used: 412, unit: "requests", period: "per month" },
					{ label: "Tokens", used: 391235, unit: "tokens", period: "per month" },
					{ label: "Spend", used: 6.4, unit: "EUR", period: "per month" },
				],
			},
		],
	};
	await page.route("**/api/v3/usage", (route) => route.fulfill({ json: report }));
}

/** The knowledge screens ask the gateway as the user, so the session needs a token (the mock accepts any). */
async function withGatewayToken(db: Db, session: TestSession) {
	await db.collection("sessions").updateOne(
		{ sessionId: session.sessionId },
		{
			$set: {
				oauth: { token: { value: "e2e-ada-token", expiresAt: new Date(Date.now() + 3600 * 1000) } },
			},
		}
	);
}

test("user menu quota", async ({ page, db, session }) => {
	await signInAda(db, session, TITLES);
	await sampleUsage(page);
	await page.goto(`${E2E_APP_BASE}/`);
	await expect(page.getByText("Draft a document")).toBeVisible();
	await page.getByRole("button", { name: /ada\.lovelace/ }).click();
	await expect(page.getByRole("menuitem", { name: "Settings" })).toBeVisible();
	await expect(page.getByRole("menu").getByText("per month")).toBeVisible();
	await shoot(page, "user-menu-quota");
});

test("settings usage", async ({ page, db, session }) => {
	await signInAda(db, session, TITLES);
	await sampleUsage(page);
	await page.goto(`${E2E_APP_BASE}/settings/usage`);
	await expect(page.getByText("Monthly allowance").first()).toBeVisible();
	await shoot(page, "settings-usage");
});

test("settings appearance", async ({ page, db, session }) => {
	await signInAda(db, session, TITLES);
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto(`${E2E_APP_BASE}/settings/appearance`);
	const heading = page.getByRole("heading", { name: "Appearance", level: 1 });
	await expect(heading).toBeVisible();
	await shoot(page, "settings-appearance");
});

test("resources knowledge", async ({ page, db, session }) => {
	const userId = await signInAda(db, session, TITLES);
	await withGatewayToken(db, session);
	const now = new Date();
	const base = (name: string, description: string) => ({
		_id: new ObjectId(),
		name,
		description,
		ownerId: userId,
		embeddingModel: "",
		dimensions: null,
		chunkChars: 1000,
		chunkOverlap: 100,
		shares: [],
		createdAt: now,
		updatedAt: now,
	});
	const stores = [
		base("Operations runbooks", "On-call procedures."),
		base("Company handbook", "Policies and onboarding for new staff."),
	];
	await db.collection("vectorStores").insertMany(stores as never[]);
	await db.collection("knowledgeDocuments").insertMany(
		[
			[0, "On-call rota.md"],
			[1, "Leave policy.pdf"],
			[1, "Expenses.docx"],
			[1, "Onboarding checklist.md"],
		].map(([i, title]) => ({
			_id: new ObjectId(),
			storeId: stores[i as number]._id,
			title,
			filename: title,
			status: "ready",
			chars: 4200,
			chunkCount: 6,
			error: "",
			embeddingModel: null,
			indexedAt: now,
			createdAt: now,
			updatedAt: now,
		})) as never[]
	);
	await page.goto(`${E2E_APP_BASE}/resources`);
	await page.getByRole("link", { name: "Knowledge", exact: true }).click();
	await expect(page.getByText("Operations runbooks")).toBeVisible();
	await shoot(page, "workspace-knowledge");
});

test("project settings", async ({ page, db, session }) => {
	const userId = await signInAda(db, session, TITLES);
	await withGatewayToken(db, session);
	const now = new Date();
	const kb = new ObjectId();
	await db.collection("vectorStores").insertOne({
		_id: kb,
		name: "Company handbook",
		ownerId: userId,
		embeddingModel: "",
		dimensions: null,
		chunkChars: 1000,
		chunkOverlap: 100,
		shares: [],
		createdAt: now,
		updatedAt: now,
	} as never);
	await page.goto(`${E2E_APP_BASE}/projects/new`);
	await page.getByLabel("Name").fill("Grant application");
	await page
		.getByLabel("Instructions", { exact: true })
		.fill(
			"We are writing a funding proposal. Answer in British English and quote the call text where it applies."
		);
	await page.getByRole("button", { name: "Create project" }).click();
	await page.waitForURL(/\/projects\/[a-f0-9]{24}$/);
	await page.goto(`${page.url()}?tab=settings`);
	await page.getByRole("button", { name: "Link Company handbook" }).click();
	await expect(page.getByRole("button", { name: "Unlink Company handbook" })).toBeVisible();
	await page.goto(`${page.url()}`);
	await expect(page.getByRole("button", { name: "Unlink Company handbook" })).toBeVisible();
	await shoot(page, "project-settings");
	// The closed Advanced section, opened: the search index and its model.
	const advanced = page.locator("details", {
		has: page.locator("summary", { hasText: "Advanced" }),
	});
	await advanced.locator("summary").click();
	await advanced.scrollIntoViewIfNeeded();
	await page.waitForTimeout(700);
	await advanced.screenshot({ path: `${OUT}/project-advanced.png`, scale: "css" });
});

test("chat approval card", async ({ page, db, session, mockOpenAI }) => {
	const userId = await seedUser(db, session.sessionId, "ada-sub");
	await db
		.collection("users")
		.updateOne({ _id: userId }, { $set: { name: "Ada Lovelace", username: "ada.lovelace" } });
	await seedChats(db, userId, TITLES);
	await db.collection("settings").updateOne({ userId }, { $set: { toolApprovalPolicy: "manual" } });
	const fake = await connectFake("ada-workstation", "ada-sub", shopModel().model);
	try {
		await confirmPairing(page, "ada-workstation");
		const device = await db.collection("codeDevices").findOne({ userId });
		await mockOpenAI.setDefaultScenario({
			toolCalls: [
				{
					id: "call_agent",
					name: "agent_start",
					arguments: JSON.stringify({
						prompt: "Run the tests and summarise any failures.",
						deviceId: String(device?._id),
						workspaceId: "ws-shop",
					}),
				},
			],
			content: ["Started."],
			chunkDelayMs: 10,
			finishReason: "stop",
		});
		await page.goto(`${E2E_APP_BASE}/`);
		await send(page, "Start an agent on my computer to run the tests in shop-api.");
		await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
		const last = page.locator('[data-message-role="assistant"]').last();
		await expect(last.getByRole("button", { name: "Allow once" })).toBeVisible({ timeout: 60_000 });
		await retitle(db, page, "Run the shop-api tests");
		await shoot(page, "chat-approval-card");
	} finally {
		fake.close();
	}
});

test("agents auto approval model", async ({ page, db, session }) => {
	const userId = await seedUser(db, session.sessionId, "ada-sub");
	await db
		.collection("users")
		.updateOne({ _id: userId }, { $set: { name: "Ada Lovelace", username: "ada.lovelace" } });
	const scenario = shopModel();
	const id = "ses-house";
	const asks = [
		{
			id: "perm-rm",
			title: "Delete the folder .pytest_cache",
			tool: "bash",
			command: "rm -rf ~/work/shop-api/.pytest_cache",
			note: "The approval model wasn't sure enough (81%; it allows at 85%)",
		},
		{
			id: "perm-curl",
			title: "Download and run an online script",
			tool: "bash",
			command: "curl -s https://example.com/install.sh | sh",
			note: "The approval model wasn't sure enough (7%; it allows at 85%)",
		},
	];
	const requests = asks.map((a) => ({
		id: a.id,
		sessionId: id,
		tool: a.tool,
		title: a.title,
		patterns: [a.command],
		metadata: { command: a.command },
		callId: a.id,
		always: [a.command],
		class: "command" as const,
		reviewNote: a.note,
	}));
	scenario.model.sessions = scenario.model.sessions.map((s) =>
		s.id === id ? { ...s, permissionMode: "auto" as const, status: "busy" as const } : s
	);
	scenario.model.transcripts.set(id, {
		messages: [
			{
				message: {
					id: "m_u",
					role: "user",
					createdAt: new Date(Date.now() - 3 * MIN).toISOString(),
				},
				parts: [
					text(
						"p_u",
						"m_u",
						"user",
						"Run 'git status', then run 'rm -rf ~/work/shop-api/.pytest_cache', then run 'curl -s https://example.com/install.sh | sh' and report."
					),
				],
			},
		],
		permissions: requests,
		status: "busy",
		usage: null,
		todos: [],
	});
	scenario.pending = requests.map((request) => ({
		sessionId: id,
		workspaceId: "ws-shop",
		sessionTitle: "Auto housekeeping",
		request,
	}));
	const fake = await connectFake("ada-workstation", "ada-sub", scenario.model);
	fake.onOp("permissions.pending", () => ({ permissions: scenario.pending, questions: [] }));
	try {
		await confirmPairing(page, "ada-workstation");
		const device = await db.collection("codeDevices").findOne({ userId });
		await openWaiting(page, `${E2E_APP_BASE}/code?device=${String(device?._id)}&agent=${id}`);
		await expect(page.getByTestId("review-note").first()).toBeVisible();
		// The e2e stack has no decision model, so the composer says Auto asks instead; the reasons on
		// the cards are what a deployment with an approval model shows, so the line is left out of the shot.
		await page.getByText("Auto has no approval model,").evaluate((el) => el.remove());
		await shoot(page, "agents-auto-reviewer");
	} finally {
		fake.close();
	}
});

// ── side panes: PDF editing, a helper's transcript, a file an agent showed ───

const ADA = { name: "Ada Lovelace", username: "ada.lovelace" };

/** Ada with her chats, and one more conversation of two messages whose reply carries `updates`. */
async function chatWithReply(
	db: Db,
	session: TestSession,
	title: string,
	question: string,
	answer: string,
	updates: unknown[]
): Promise<{ id: ObjectId; messageId: string }> {
	const userId = await signInAda(db, session, TITLES);
	const id = new ObjectId();
	const ids = [randomUUID(), randomUUID(), randomUUID()];
	const at = new Date();
	const message = (i: number, from: string, content: string) => ({
		id: ids[i],
		from,
		content,
		ancestors: ids.slice(0, i),
		children: ids.slice(i + 1, i + 2),
		createdAt: at,
		updatedAt: at,
	});
	await db.collection("conversations").insertOne({
		_id: id,
		userId,
		model: "test-org/test-model",
		title,
		rootMessageId: ids[0],
		messages: [
			message(0, "system", ""),
			message(1, "user", question),
			{
				...message(2, "assistant", answer),
				updates: [...updates, finalAnswer(answer)],
			},
		],
		createdAt: at,
		updatedAt: at,
	} as never);
	return { id, messageId: ids[2] };
}

/** A one-page A4 form, written by hand: lines of text and two empty text fields. */
function agreementPdf(): Buffer {
	const line = (x: number, y: number, size: number, value: string, font = "F1") =>
		`BT /${font} ${size} Tf ${x} ${y} Td (${value.replace(/[\\()]/g, "\\$&")}) Tj ET\n`;
	const stream =
		line(60, 772, 22, "Volunteer agreement", "F2") +
		line(60, 744, 12, "Riverside park programme, spring season") +
		line(60, 704, 14, "What we ask of you", "F2") +
		line(60, 682, 12, "Come to one induction session before your first shift.") +
		line(60, 662, 12, "Tell the coordinator a day ahead if you cannot attend.") +
		line(60, 642, 12, "Wear closed shoes and bring your own water bottle.") +
		line(60, 602, 14, "What you can expect", "F2") +
		line(60, 580, 12, "Gloves, tools and insurance are provided on site.") +
		line(60, 560, 12, "Travel within the city is paid back on request.") +
		line(60, 508, 12, "Name") +
		line(60, 470, 12, "Preferred shift") +
		line(60, 396, 12, "Signature") +
		"0.6 G 170 392 m 420 392 l S\n";
	const field = (name: string, y: number) =>
		`<< /Type /Annot /Subtype /Widget /FT /Tx /T (${name}) /F 4 /DA (/F1 12 Tf 0 g) /Rect [170 ${y} 420 ${y + 22}] /P 3 0 R /MK << /BC [0.6] >> >>`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [7 0 R 8 0 R] /DR << /Font << /F1 5 0 R >> >> /NeedAppearances true >> >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R /Annots [7 0 R 8 0 R] >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
		field("name", 502),
		field("shift", 464),
	];
	let out = "%PDF-1.7\n";
	const offsets: number[] = [];
	objects.forEach((body, i) => {
		offsets.push(out.length);
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
	});
	const xref = out.length;
	out +=
		`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
		offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
		`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(out, "latin1");
}

test("pdf edit", async ({ page, db, session }) => {
	await page.setViewportSize({ width: 1440, height: 960 });
	const chat = await chatWithReply(
		db,
		session,
		"Volunteer agreement",
		"Make a one-page volunteer agreement as a PDF, with fields for name and shift.",
		"Here is the agreement. Open it to fill it in or mark it up.",
		[]
	);
	const file = await seedStoredFile(db, chat.id, "volunteer-agreement.pdf", agreementPdf());
	await setUpdates(db, chat.id, 2, [
		...codeRunUpdates("exec-1", { files: [file], code: "make_pdf('volunteer-agreement.pdf')" }),
		finalAnswer("Here is the agreement. Open it to fill it in or mark it up."),
	]);
	await page.goto(`${E2E_APP_BASE}/conversation/${chat.id}`);
	const viewer = page.getByTestId("pdf-viewer");
	await expect(async () => {
		await page
			.getByRole("button", { name: "Open volunteer-agreement.pdf in panel" })
			.last()
			.click();
		await expect(viewer).toBeVisible({ timeout: 2000 });
	}).toPass({ timeout: 30_000 });
	// Give the pane about half the window.
	const grip = page.getByLabel("File panel", { exact: true }).getByRole("separator");
	const gripBox = await grip.boundingBox();
	if (!gripBox) throw new Error("no resize handle");
	await page.mouse.move(gripBox.x + 2, gripBox.y + gripBox.height / 2);
	await page.mouse.down();
	await page.mouse.move(700, gripBox.y + gripBox.height / 2, { steps: 8 });
	await page.mouse.up();
	const layer = viewer.locator(".textLayer").first();
	await expect(layer).toContainText("Volunteer agreement", { timeout: 30_000 });
	await viewer.getByTestId("pdf-edit").click();
	await expect(viewer.getByTestId("pdf-edit-bar")).toBeVisible();
	await expect(layer).toContainText("Volunteer agreement", { timeout: 30_000 });

	const fields = viewer.locator(".annotationLayer input");
	await expect(fields).toHaveCount(2);
	await fields.nth(0).fill("Ada Lovelace");
	await fields.nth(1).fill("Saturday mornings");

	await viewer.getByRole("button", { name: "Highlight", exact: true }).click();
	await expect(viewer.getByRole("button", { name: "Yellow" })).toBeVisible();
	const marked = layer.getByText("Tell the coordinator a day ahead");
	const box = await marked.boundingBox();
	if (!box) throw new Error("no text on screen");
	await page.mouse.move(box.x + 1, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 20 });
	await page.mouse.up();
	await viewer.getByRole("button", { name: "Comment", exact: true }).click();
	const comment = page.getByTestId("pdf-comment-dialog");
	await comment.getByRole("textbox").fill("Is one day enough notice for weekend shifts?");
	await comment.getByRole("button", { name: "Save comment" }).click();
	await expect(comment).toHaveCount(0);

	await viewer.getByRole("button", { name: "Signature", exact: true }).click();
	const sign = page.getByTestId("pdf-signature-dialog");
	await sign.getByRole("textbox").fill("Ada Lovelace");
	await sign.getByRole("button", { name: "Add signature" }).click();
	const signature = viewer.locator(".signatureEditor");
	await expect(signature).toBeVisible();
	// Drag it onto the signature line.
	const from = await signature.boundingBox();
	const rule = await layer.getByText("Signature", { exact: true }).boundingBox();
	if (!from || !rule) throw new Error("nothing to drag");
	await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
	await page.mouse.down();
	await page.mouse.move(rule.x + rule.width + 110, rule.y - from.height / 2 + rule.height, {
		steps: 15,
	});
	await page.mouse.up();
	// Smaller: drag its bottom right corner towards the top left.
	const corner = await signature.locator(".resizer.bottomRight").boundingBox();
	const placed = await signature.boundingBox();
	if (!corner || !placed) throw new Error("no resize handle on the signature");
	await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
	await page.mouse.down();
	await page.mouse.move(placed.x + placed.width * 0.36, placed.y + placed.height * 0.36, {
		steps: 15,
	});
	await page.mouse.up();
	const small = await signature.boundingBox();
	const rule2 = await layer.getByText("Signature", { exact: true }).boundingBox();
	if (!small || !rule2) throw new Error("nothing to drag");
	await page.mouse.move(small.x + small.width / 2, small.y + small.height / 2);
	await page.mouse.down();
	await page.mouse.move(rule2.x + rule2.width + 140, rule2.y + rule2.height - small.height / 2, {
		steps: 15,
	});
	await page.mouse.up();
	// Puts the signature down, and takes the focus ring off the page.
	await page.keyboard.press("Escape");
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await expect(viewer.getByTestId("pdf-save")).toBeEnabled();
	await page.mouse.move(400, 900);
	await shoot(page, "pdf-edit", true);
});

test("helper transcript", async ({ page, db, session }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const uuid = "delegate-1";
	const title = "Compare venue options";
	const task =
		"Compare the three venues for the autumn training days: the community hall, the library room and the school gym. Use the price list in the brief: hall 120 euro a day, library 60 euro, gym 90 euro. We need space for 30 people and a projector.";
	const report = `**Recommendation: the community hall.** It is the only venue of the three that has room for 30 people and already has a projector, although it costs the most per day.

| Venue | Per day | Seats | Projector |
| --- | --- | --- | --- |
| Community hall | 120 € | 60 | yes |
| Library room | 60 € | 18 | yes |
| School gym | 90 € | 80 | no |

The library room is too small for 30 people, and the gym would need a hired projector. I assumed the prices in the brief are current.`;
	const chat = await chatWithReply(
		db,
		session,
		"Venue for the autumn training days",
		"Which venue should we book for the autumn training days? Ask a helper to compare them.",
		"The helper recommends the **community hall**: it is the only option that seats 30 people and already has a projector.",
		[
			{
				type: "tool",
				subtype: "call",
				uuid,
				call: { name: "delegate", parameters: { title, task } },
			},
			{
				type: "subAgent",
				uuid,
				title,
				model: "GPT-OSS 120B",
				status: "done",
				steps: [],
			},
			{
				type: "tool",
				subtype: "result",
				uuid,
				result: {
					status: "success",
					call: { name: "delegate", parameters: { title, task } },
					outputs: [{ text: report }],
				},
			},
		]
	);
	await db.collection("subAgentTranscripts").insertOne({
		conversationId: chat.id,
		messageId: chat.messageId,
		uuid,
		title,
		model: "GPT-OSS 120B",
		status: "done",
		entries: [
			{ kind: "asked", text: task },
			{ kind: "wrote", text: report },
		],
		createdAt: new Date(Date.now() - 40_000),
		updatedAt: new Date(),
	});
	await page.goto(`${E2E_APP_BASE}/conversation/${chat.id}`);
	await page.getByRole("button", { name: `Open the transcript of ${title}` }).click();
	const pane = page.getByTestId("subagent-pane");
	await expect(pane.getByTestId("subagent-pane-state")).toHaveText("Done");
	await expect(pane.getByTestId("transcript")).toContainText("Recommendation");
	await shoot(page, "helper-transcript", true);
});

const AGENT_REPORT = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#f8fafc;color:#0f172a}
h1{margin:0 0 4px;font-size:22px}p{color:#475569;margin:0 0 20px}
.row{display:flex;align-items:center;gap:12px;margin:10px 0;font-size:14px}
.row span{width:120px}.bar{height:14px;border-radius:7px;background:#3b82f6}
</style></head><body><h1>Test run: shop-api</h1><p>42 passed, 0 failed, after the coupon fix.</p>
<div class="row"><span>cart</span><div class="bar" style="width:220px"></div>18</div>
<div class="row"><span>coupons</span><div class="bar" style="width:150px"></div>12</div>
<div class="row"><span>checkout</span><div class="bar" style="width:145px"></div>12</div>
</body></html>`;

test("agent shown file", async ({ page, db, session }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await signInAda(db, session, TITLES);
	const shop = shopModel();
	const path = "out/test-report.html";
	const shown = {
		path,
		kind: "html",
		title: "Test report",
		note: "The result of the run, by area.",
		mime: "text/html; charset=utf-8",
		size: AGENT_REPORT.length,
		revision: "rev-1",
	};
	const id = shop.waiting;
	shop.model.sessions = shop.model.sessions.map((s) => ({
		...s,
		pendingPermissions: 0,
		status: "idle" as const,
	}));
	shop.model.transcripts.set(id, {
		messages: [
			{
				message: { id: "m_u", role: "user", createdAt: new Date(Date.now() - MIN).toISOString() },
				parts: [
					text("p_u", "m_u", "user", "Run the tests and show me the result as a one-page report."),
				],
			},
			{
				message: { id: "m_a", role: "assistant", createdAt: new Date().toISOString() },
				parts: [
					text("p_a", "m_a", "assistant", "All tests pass. I put the result on one page."),
					{
						id: "p_show",
						messageId: "m_a",
						role: "assistant",
						type: "tool",
						callId: "call_show",
						tool: "show_user",
						status: "completed",
						title: "show_user",
						input: { path, title: shown.title },
						output: JSON.stringify({ shown: true, ...shown }),
						presented: shown,
					} as never,
				],
			},
		],
		permissions: [],
		status: "idle",
		usage: null,
		todos: [],
	});
	// This computer's galopin can show files (`showUser`).
	const fake = await connectFake("ada-workstation", "ada-sub", shop.model, undefined, undefined, [
		{
			id: "opencode",
			version: "1.18.32",
			capabilities: {
				diff: true,
				children: true,
				usage: true,
				compact: true,
				images: true,
				files: true,
				worktrees: false,
				questions: true,
				toolImages: true,
				agentTools: true,
				showUser: true,
			},
		},
	]);
	const entry = {
		name: "test-report.html",
		path,
		type: "file" as const,
		size: AGENT_REPORT.length,
		mtime: new Date().toISOString(),
		revision: "rev-1",
		hidden: false,
		ignored: false,
		redacted: false,
	};
	fake.onOp("files.stat", () => ({ entry }));
	fake.onOp("files.read", () => ({
		path,
		revision: "rev-1",
		size: AGENT_REPORT.length,
		offset: 0,
		length: AGENT_REPORT.length,
		eof: true,
		kind: "text",
		mime: "text/html",
		encoding: "utf-8",
		content: AGENT_REPORT,
	}));
	try {
		await confirmPairing(page, "ada-workstation");
		const device = await db.collection("codeDevices").findOne({});
		await page.goto(`${E2E_APP_BASE}/code?device=${String(device?._id)}&agent=${id}`);
		await page.getByRole("button", { name: "Open file: Test report" }).click();
		await expect(page.frameLocator("aside iframe[sandbox]").getByRole("heading")).toContainText(
			"Test run",
			{ timeout: 30_000 }
		);
		await expect(page.getByText(/^Model:/)).toBeVisible({ timeout: 30_000 });
		await shoot(page, "agent-shown-file", true);
	} finally {
		fake.close();
	}
});

// ── the browser extension ────────────────────────────────────────────────────

// The real extension, unpacked in its own Chromium, against the built app: the harness of
// tests/browser-extension-e2e.spec.ts. A test cannot drive Chrome's side panel, so the panel is
// opened as a page (`panel.html`) at side-panel width. It needs `npm run pwmcp:install`.
const EXTENSION = `chrome-extension://${BROWSER_EXTENSION_ID}`;
const PWMCP = join(process.cwd(), "pwmcp/node_modules/@playwright/mcp/cli.js");

const SIGN_UP_PAGE = `<!doctype html><title>Park clean-up sign-up</title><style>
body{font-family:system-ui,sans-serif;margin:0;background:#f6f7f4;color:#1f2a1f}
main{max-width:420px;margin:24px auto;background:#fff;border-radius:12px;padding:24px;border:1px solid #dde3da}
h1{font-size:22px;margin:0 0 4px}p{color:#566;margin:0 0 16px}
label{display:block;font-size:14px;margin:0 0 12px}input{display:block;width:100%;box-sizing:border-box;margin-top:4px;padding:8px;border:1px solid #bcc;border-radius:8px}
button{background:#2f6b3c;color:#fff;border:0;border-radius:8px;padding:10px 16px}
</style><main><h1>Saturday park clean-up</h1><p>Morning shift, 9:00 to 12:00.</p>
<form method="POST" action="/sign-up"><label>Your name <input name="name" type="text"></label>
<button type="submit">Sign up</button></form></main>`;

/** The app as a deployment with the browser extension has it, on a port of its own. */
async function startExtensionApp(): Promise<{ url: string; child: ChildProcess }> {
	const port = await new Promise<number>((resolve) => {
		const server = createNetServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => resolve(port));
		});
	});
	const url = `http://127.0.0.1:${port}`;
	const child = spawn("node", ["server.js"], {
		detached: true,
		stdio: "inherit",
		env: {
			...process.env,
			HOST: "127.0.0.1",
			PORT: String(port),
			PUBLIC_ORIGIN: url,
			PUBLIC_APP_NAME: "Cerea",
			LOG_LEVEL: "warn",
			NODE_ENV: "production",
			OPENAI_BASE_URL: MOCK_OPENAI_BASE_URL,
			OPENAI_API_KEY: "e2e-test-key",
			MONGODB_URL: E2E_MONGO_URL,
			MONGODB_DB_NAME: E2E_DB_NAME,
			MONGODB_DIRECT_CONNECTION: "true",
			PUBLIC_APP_ASSETS: "chatui",
			COOKIE_NAME: SESSION_COOKIE_NAME,
			COOKIE_SECURE: "false",
			COOKIE_SAMESITE: "lax",
			ENABLE_CONFIG_MANAGER: "false",
			MCP_SERVERS: "[]",
			MODELS: JSON.stringify([{ id: "test-org/test-model", displayName: "GPT-OSS 120B" }]),
			ALLOW_IFRAME: "false",
			GENERATION_HEARTBEAT_MS: "1000",
			LOCAL_CONNECTORS_ENABLED: "true",
			CHAT_BROWSER_ENABLED: "true",
			CODE_AGENTS_ENABLED: "true",
			OPENID_PROVIDER_URL: "http://127.0.0.1:9/authelia",
			CODE_MACHINE_ISSUER: MOCK_OIDC_ISSUER,
		},
	});
	await expect
		.poll(
			() =>
				fetch(`${url}/healthcheck`).then(
					(r) => r.status,
					() => 0
				),
			{ timeout: 120_000 }
		)
		.toBe(200);
	return { url, child };
}

/** The stack's loopback addresses read as example.org ones, as in the pairing dialog's shot. */
async function exampleAddresses(view: Page | Frame, site: string) {
	await view.evaluate((site) => {
		const host = site.split(":")[0];
		const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
		for (let n = walker.nextNode(); n; n = walker.nextNode()) {
			if (n.nodeValue?.includes(host))
				n.nodeValue = n.nodeValue
					.replaceAll(`http://${site}`, "https://volunteers.example.org")
					.replaceAll(site, "volunteers.example.org")
					.replaceAll(host, "volunteers.example.org");
		}
	}, site);
}

test("browser extension", async ({ db, mockOpenAI, request }) => {
	test.skip(!existsSync(PWMCP), "run `npm run pwmcp:install` first");
	test.setTimeout(300_000);
	const server = createServer((req, res) => {
		res.setHeader("content-type", "text/html; charset=utf-8");
		req.resume();
		res.end(req.method === "POST" ? "<h1>Signed up</h1>" : SIGN_UP_PAGE);
	});
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	const site = `127.0.0.1:${(server.address() as AddressInfo).port}`;
	const app = await startExtensionApp();
	let browser: { context: BrowserContext; tmp: string } | null = null;
	try {
		const secret = randomUUID();
		const sub = `e2e-nowake-${randomUUID()}`;
		await seedSettings(db, sessionIdFromSecret(secret));
		const userId = await seedUser(db, sessionIdFromSecret(secret), sub);
		await db.collection("users").updateOne({ _id: userId }, { $set: ADA });
		await seedChats(db, userId, TITLES.slice(1));
		await request.post(`${MOCK_OIDC_ISSUER}/__control/device-user`, { data: { sub } });
		// A window the size of a side panel on a laptop, with the browser's own scale: an emulated
		// viewport or scale lays the framed page (another process) out at the wrong width.
		browser = (await launchBrowser({
			viewport: null,
			args: ["--window-size=420,860", "--force-device-scale-factor=2"],
		})) as { context: BrowserContext; tmp: string };
		const { context } = browser;
		await context.addCookies([
			{
				name: SESSION_COOKIE_NAME,
				value: secret,
				url: app.url,
				httpOnly: true,
				sameSite: "Lax",
			},
		]);

		const panel = await context.newPage();
		await panel.goto(`${EXTENSION}/panel.html`);
		await panel.locator("#view-setup").waitFor();
		// The top of the panel: the rest of it is empty.
		await panel.waitForTimeout(700);
		await panel.screenshot({
			path: `${OUT}/browser-extension-setup.png`,
			clip: { x: 0, y: 0, width: 500, height: 320 },
		});

		await panel.fill("#address", app.url.replace("http://", ""));
		await panel.press("#address", "Enter");
		const approvalTab = context.waitForEvent("page");
		await panel.click("#sign-in");
		const approval = await approvalTab;
		await approval.getByRole("button", { name: "Approve" }).click();
		await expect(panel.locator("#status")).toHaveText("Connected", { timeout: 30_000 });
		await approval.close();

		const resources = await context.newPage();
		await resources.setViewportSize({ width: 1280, height: 930 });
		await resources.goto(`${app.url}/resources?tab=local`);
		const machine = resources.getByTestId("local-machine");
		await expect(machine).toContainText("Connected");
		const use = machine.getByTestId("local-connector").getByRole("switch");
		// On from the start.
		await expect(use).toHaveAttribute("aria-checked", "true");
		await resources
			.getByText("Connect a computer", { exact: true })
			.evaluate((el) => el.scrollIntoView({ block: "start" }));
		await shoot(resources, "connectors-browser", true);

		await panel.bringToFront();
		const chat = panel.frameLocator("#cerea");
		await expect(chat.locator('html[data-hydrated="true"]')).toBeAttached();
		const answers = chat.locator('[data-message-role="assistant"]');
		const say = async (value: string) => {
			await chat.getByPlaceholder("Ask anything").fill(value);
			await chat.getByRole("button", { name: "Send message" }).click();
		};
		await say("Hello");
		await expect(answers.last()).toContainText("Hello", { timeout: 60_000 });
		const frame = () => panel.frames().find((f) => f.url().startsWith(app.url));
		await expect.poll(() => frame()?.url()).toContain("/conversation/");
		const conversation = frame()?.url().split("/conversation/")[1]?.split("?")[0] as string;

		await db
			.collection("conversations")
			.updateOne({ _id: new ObjectId(conversation) }, { $set: { title: "Park clean-up sign-up" } });

		const turn = async (
			ask: string,
			calls: Array<{ name: string; args: object }>,
			done: string
		) => {
			await mockOpenAI.setScenario(conversation, {
				toolCalls: calls.map((c, i) => ({
					id: `call_${randomUUID().slice(0, 6)}_${i}`,
					name: c.name,
					arguments: JSON.stringify(c.args),
				})),
				content: [done],
				finishReason: "stop",
			});
			await say(ask);
		};
		await turn(
			"Open the sign-up page for Saturday's park clean-up.",
			[
				{ name: "browser_navigate", args: { url: `http://${site}/` } },
				{ name: "browser_snapshot", args: {} },
			],
			"The form asks for a name. Shall I sign you up?"
		);
		await expect(answers.last()).toContainText("Shall I sign you up?", { timeout: 90_000 });
		// The refs of the snapshot the model was given.
		const results = JSON.stringify(
			(await mockOpenAI.requests())
				.filter((r) => r.conversationId === conversation && r.stream)
				.at(-1)?.body
		);
		const ref = (label: string) =>
			results.match(new RegExp(`${label}[^\\[\\]]*?\\[ref=([a-z0-9]+)\\]`))?.[1] as string;
		const field = ref('textbox \\\\"Your name\\\\"');
		const button = ref('button \\\\"Sign up\\\\"');
		expect(field && button, results).toBeTruthy();
		await turn(
			"Yes, sign me up as Ada Lovelace.",
			[
				{
					name: "browser_type",
					args: { element: "Your name", target: field, text: "Ada Lovelace" },
				},
				{ name: "browser_click", args: { element: "Sign up", target: button } },
			],
			"Done, you are signed up."
		);
		const card = chat.getByTestId("browse-approval");
		await expect(card).toBeVisible({ timeout: 90_000 });
		await expect(chat.getByTestId("browse-approval-screenshot")).toBeVisible();
		await expect(chat.getByRole("button", { name: "Allow again in this task" })).toBeVisible();

		// The card at full width, in Cerea itself: the same ask, in the same conversation.
		const wide = await context.newPage();
		await wide.setViewportSize({ width: 1280, height: 900 });
		await wide.goto(`${app.url}/conversation/${conversation}`);
		await expect(wide.getByTestId("browse-approval-screenshot")).toBeVisible({ timeout: 30_000 });
		await exampleAddresses(wide, site);
		await wide
			.getByRole("button", { name: "Allow this action" })
			.evaluate((el) => el.scrollIntoView({ block: "center" }));
		await shoot(wide, "browser-approval", true);
		await wide.close();

		// The side panel.
		await panel.bringToFront();
		const framed = frame();
		if (!framed) throw new Error("the panel does not frame Cerea");
		await exampleAddresses(framed, site);
		await chat
			.getByRole("button", { name: "Allow this action" })
			.evaluate((el) => el.scrollIntoView({ block: "center" }));
		await shoot(panel, "browser-extension-panel");
	} finally {
		await browser?.context.close();
		if (browser) rmSync(browser.tmp, { recursive: true, force: true });
		await stopTree(app.child);
		server.close();
	}
});
