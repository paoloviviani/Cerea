/**
 * The Cerea browser extension against the built app, end to end (ADR 0149, PROTOCOL.md §10.9).
 *
 * Nothing is stubbed except the identity provider and the model: the app as built, the unpacked
 * extension in Chromium signing in through its own side panel page with the device flow, the
 * pinned `@playwright/mcp` that the app starts and pipes to the extension, and a small local
 * website as the target.
 *
 * Two things a test cannot do are done the way the extension's own end-to-end test does them:
 * the panel is opened as a page (`panel.html`), since the toolbar button's side panel cannot be
 * driven, and the copy of the extension that is loaded is granted the test's hosts in its
 * manifest, since Chrome's permission prompt cannot be answered. The shipped manifest is not
 * changed (`extension/test/e2e/harness.mjs`).
 *
 * The app here is started by this spec, from the same build and against the same database: the
 * shared one runs with `ALLOW_IFRAME=true`, which would hide whether the real `frame-ancestors`
 * lets the extension's panel frame Cerea.
 *
 * It needs `npm run pwmcp:install`; CI has it, a developer's checkout may not. `HEADED=1` shows
 * the browser, `E2E_SCREENSHOT_DIR` keeps pictures of what the user sees.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { unzipSync } from "fflate";
import { chromium } from "playwright";
import type { BrowserContext, FrameLocator, Page } from "playwright/test";
import {
	test,
	expect,
	E2E_DB_NAME,
	E2E_MONGO_URL,
	MOCK_OIDC_ISSUER,
	MOCK_OPENAI_BASE_URL,
	SESSION_COOKIE_NAME,
	seedSettings,
	sessionIdFromSecret,
	type MockOpenAIControl,
} from "./fixtures";
import { seedUser } from "./machineHarness";
import { stopTree } from "./e2eProc";
import { BROWSER_EXTENSION_ID } from "../src/lib/types/browserExtension";
import { launchBrowser } from "../extension/test/e2e/harness.mjs";

const EXTENSION = `chrome-extension://${BROWSER_EXTENSION_ID}`;
const PWMCP = join(process.cwd(), "pwmcp/node_modules/@playwright/mcp/cli.js");
const SHOTS = process.env.E2E_SCREENSHOT_DIR;
/** `STOPPED_DETAIL` of extension/sw/app.js, which the app's type check does not take in. */
const STOPPED_DETAIL =
	"The user stopped browser control from the browser's debugging bar. Do not try again. Tell the user they can resume it with Resume in the Cerea side panel.";

interface Site {
	origin: string;
	/** Every POST the pages sent, as "path body". */
	posts: string[];
	stop(): Promise<void>;
}

/** A contact form (Save commits), a plain button, and a private page of the user's own. */
async function startSite(): Promise<Site> {
	const posts: string[] = [];
	const server: Server = createServer((req, res) => {
		const path = new URL(req.url ?? "/", "http://x").pathname;
		if (req.method === "POST") {
			const chunks: Buffer[] = [];
			req.on("data", (d: Buffer) => chunks.push(d));
			req.on("end", () => {
				posts.push(`${path} ${Buffer.concat(chunks).toString("utf8")}`.trim());
				res.setHeader("content-type", "text/html");
				res.end("<!doctype html><title>Saved</title><h1>Saved</h1>");
			});
			return;
		}
		res.setHeader("content-type", "text/html");
		if (path === "/private") {
			res.end("<!doctype html><title>Private notes</title><h1>Private notes</h1>");
			return;
		}
		res.end(`<!doctype html><title>Contact form</title><h1>Contact</h1>
<form method="POST" action="/save"><label>Note <input name="note" type="text"></label>
<button type="button" onclick="this.textContent='Shown'">Show details</button>
<button type="submit">Save</button></form>`);
	});
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	return {
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		posts,
		stop: () => new Promise((ok) => server.close(() => ok())),
	};
}

const freePort = () =>
	new Promise<number>((resolve) => {
		const server = createNetServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => resolve(port));
		});
	});

/** The built app as a deployment with the browser extension has it: framing left at the default. */
async function startApp(): Promise<{ url: string; child: ChildProcess }> {
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOST: "127.0.0.1",
		PORT: String(port),
		PUBLIC_ORIGIN: url,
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
		ALLOW_IFRAME: "false",
		// As in playwright.config.ts: the shared app, on the same database, ends any turn whose
		// heartbeat is older than 5 s, and a turn here waits on an approval card.
		GENERATION_HEARTBEAT_MS: "1000",
		LOCAL_CONNECTORS_ENABLED: "true",
		CHAT_BROWSER_ENABLED: "true",
		OPENID_PROVIDER_URL: "http://127.0.0.1:9/authelia",
		CODE_MACHINE_ISSUER: MOCK_OIDC_ISSUER,
	};
	const child = spawn("node", ["server.js"], { env, detached: true, stdio: "inherit" });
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

interface ToolResult {
	name: string;
	content: string;
}

/** The tool results the model was given in the latest request of a conversation. */
async function toolResults(mock: MockOpenAIControl, conversationId: string): Promise<ToolResult[]> {
	const last = (await mock.requests())
		.filter((r) => r.conversationId === conversationId && r.stream)
		.at(-1);
	const messages = (last?.body.messages ?? []) as Array<{
		role: string;
		content: unknown;
		tool_calls?: Array<{ id: string; function: { name: string } }>;
		tool_call_id?: string;
	}>;
	const names = new Map<string, string>();
	for (const m of messages) for (const c of m.tool_calls ?? []) names.set(c.id, c.function.name);
	return messages
		.filter((m) => m.role === "tool")
		.map((m) => ({
			name: names.get(m.tool_call_id ?? "") ?? "?",
			content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
		}));
}

/** The ref of the latest snapshot's line that matches. */
function refIn(results: ToolResult[], pattern: RegExp): string {
	const text = results.map((r) => r.content).join("\n");
	const line = text
		.split("\n")
		.reverse()
		.find((l) => pattern.test(l));
	const ref = line?.match(/\[ref=([a-z0-9]+)\]/)?.[1];
	expect(ref, `no ref for ${pattern} in\n${text}`).toBeTruthy();
	return ref as string;
}

async function shot(page: Page, name: string): Promise<void> {
	if (!SHOTS) return;
	mkdirSync(SHOTS, { recursive: true });
	await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

test.describe("the browser extension with the built app", () => {
	test.skip(({ browserName }) => browserName !== "chromium", "an extension needs Chromium");
	// CI installs the engine; there a missing one is a failure, not a skip.
	test.skip(!existsSync(PWMCP) && !process.env.CI, "run `npm run pwmcp:install` first");
	test.describe.configure({ timeout: 300_000 });

	let app: { url: string; child: ChildProcess } | null = null;
	let site: Site | null = null;
	let browser: { context: BrowserContext; tmp: string } | null = null;

	test.afterEach(async () => {
		await browser?.context.close();
		if (browser) rmSync(browser.tmp, { recursive: true, force: true });
		if (app) await stopTree(app.child);
		await site?.stop();
		browser = null;
		app = null;
		site = null;
	});

	test("sign in, drive the tab group from the panel's chat with approvals, sign out and in, remove", async ({
		db,
		mockOpenAI,
		request,
	}) => {
		app = await startApp();
		site = await startSite();
		const target = site;
		const cerea = app.url;

		// A user who is signed in to Cerea in this browser, and whom the provider knows.
		const secret = randomUUID();
		const sub = `e2e-nowake-${randomUUID()}`;
		await seedSettings(db, sessionIdFromSecret(secret));
		await seedUser(db, sessionIdFromSecret(secret), sub);
		await request.post(`${MOCK_OIDC_ISSUER}/__control/device-user`, { data: { sub } });

		browser = (await launchBrowser()) as { context: BrowserContext; tmp: string };
		const { context } = browser;
		await context.addCookies([
			{ name: SESSION_COOKIE_NAME, value: secret, url: cerea, httpOnly: true, sameSite: "Lax" },
		]);
		const worker = async () =>
			context.serviceWorkers().find((w) => w.url().startsWith(EXTENSION)) ??
			(await context.waitForEvent("serviceworker"));
		/** The tab groups, with their tabs' addresses, as the extension sees them. */
		const groups = async () =>
			(await worker()).evaluate(async () => {
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const chrome = (globalThis as any).chrome;
				const tabs = await chrome.tabs.query({});
				return (await chrome.tabGroups.query({})).map((g: { id: number; title: string }) => ({
					title: g.title,
					urls: tabs
						.filter((t: { groupId: number }) => t.groupId === g.id)
						.map((t: { url: string }) => t.url),
				}));
			});

		// The user's own tab, which is not the assistant's business.
		const own = context.pages()[0];
		await own.goto(`${target.origin}/private`);

		// 1. The panel: the group appears on opening, then the address and the device flow.
		// Left at the context's size (360 x 640, a narrow side panel): a viewport larger than the
		// window puts the framed page outside it, where clicks never arrive.
		const panel = await context.newPage();
		await panel.goto(`${EXTENSION}/panel.html`);
		await panel.locator("#view-setup").waitFor();
		await expect.poll(groups).toEqual([{ title: "Cerea", urls: ["about:blank"] }]);

		await panel.fill("#address", cerea.replace("http://", ""));
		await panel.press("#address", "Enter");
		const approvalTab = context.waitForEvent("page");
		await panel.click("#sign-in");
		const approval = await approvalTab;
		await approval.getByRole("button", { name: "Approve" }).click();
		await expect(panel.locator("#status")).toHaveText("Connected", { timeout: 30_000 });
		await approval.close();

		// 2. Resources > Connectors lists it, with nothing to approve.
		const resources = await context.newPage();
		await resources.setViewportSize({ width: 1280, height: 800 });
		await resources.goto(`${cerea}/resources?tab=mcp`);
		const machine = resources.getByTestId("local-machine");
		await expect(machine).toHaveCount(1);
		await expect(machine).toContainText("Browser extension");
		await expect(machine).toContainText("Connected");
		await expect(resources.getByTestId("local-pending-machine")).toHaveCount(0);
		const name = (await machine.getByRole("heading").first().innerText()).trim();
		expect(name).toMatch(/^Chrome on /);
		// A computer that connected by itself starts with its switch off: the user turns it on.
		const use = machine.getByTestId("local-connector").getByRole("switch");
		await expect(use).toHaveAttribute("aria-checked", "false");
		await use.click();
		await expect(use).toHaveAttribute("aria-checked", "true");
		await expect.poll(() => db.collection("connectorSwitches").findOne({})).not.toBeNull();
		await shot(resources, "connectors");

		// 3. The chat, framed in the panel: the app's one framing policy lets this extension in.
		expect((await request.get(`${cerea}/`)).headers()["content-security-policy"]).toBe(
			`frame-ancestors 'self' ${EXTENSION};`
		);
		await panel.bringToFront();
		const chat: FrameLocator = panel.frameLocator("#cerea");
		const composer = chat.getByPlaceholder("Ask anything");
		const sendButton = chat.getByRole("button", { name: "Send message" });
		await composer.waitFor();
		await expect(chat.locator('html[data-hydrated="true"]')).toBeAttached();
		const say = async (text: string) => {
			await composer.fill(text);
			await sendButton.click();
		};
		const answers = chat.locator('[data-message-role="assistant"]');

		await say("hello");
		await expect(answers.last()).toContainText("Hello", { timeout: 60_000 });
		const frame = panel.frames().find((f) => f.url().startsWith(cerea));
		await expect.poll(() => frame?.url()).toContain("/conversation/");
		const conversation = frame?.url().split("/conversation/")[1]?.split("?")[0] as string;

		let turns = 0;
		/** One user turn in which the model makes these calls, then says `done`. */
		const turn = async (calls: Array<{ name: string; args: object }>, done: string) => {
			turns += 1;
			await mockOpenAI.setScenario(conversation, {
				toolCalls: calls.map((c, i) => ({
					id: `call_${turns}_${i}`,
					name: c.name,
					arguments: JSON.stringify(c.args),
				})),
				content: [done],
				finishReason: "stop",
			});
			await say(`go ${turns}`);
		};
		const finished = (text: string) =>
			expect(answers.last()).toContainText(text, { timeout: 90_000 });
		const card = chat.getByTestId("browse-approval");
		const open = [
			{ name: "browser_navigate", args: { url: `${target.origin}/` } },
			{ name: "browser_snapshot", args: {} },
		];
		const fields = async () => {
			const results = await toolResults(mockOpenAI, conversation);
			return {
				note: refIn(results, /textbox "Note"/),
				show: refIn(results, /button "Show details"/),
				save: refIn(results, /button "Save"/),
			};
		};

		// 4. Look, type and press a plain button: no card. Save commits: a card, and nothing
		// reaches the site before Allow.
		await turn(open, "I looked at the page.");
		await finished("I looked at the page.");
		let refs = await fields();
		// The assistant is given the browser's tools.
		const offered = (await mockOpenAI.requests())
			.filter((r) => r.conversationId === conversation && r.stream)
			.at(-1);
		expect(JSON.stringify(offered?.body)).toContain("browser_click");

		await turn(
			[
				{ name: "browser_type", args: { element: "Note", target: refs.note, text: "hello" } },
				{ name: "browser_click", args: { element: "Show details", target: refs.show } },
				{ name: "browser_click", args: { element: "Save", target: refs.save } },
			],
			"Saved it."
		);
		await expect(card).toBeVisible({ timeout: 90_000 });
		await expect(card).toHaveCount(1);
		await expect(chat.getByTestId("browse-approval-screenshot")).toBeVisible();
		await expect(chat.getByTestId("browse-approval-url")).toContainText(
			target.origin.replace("http://", "")
		);
		expect(target.posts).toEqual([]);
		const allow = chat.getByRole("button", { name: "Allow this action" });
		await allow.evaluate((el) => el.scrollIntoView({ block: "center" }));
		await shot(panel, "panel-approval-card");
		await allow.click();
		await finished("Saved it.");
		await expect.poll(() => target.posts).toEqual(["/save note=hello"]);
		for (const r of (await toolResults(mockOpenAI, conversation)).slice(-3)) {
			expect(r.content, r.name).not.toMatch(/refus|not allowed|denied/i);
		}
		await shot(panel, "panel-chat");

		// Deny leaves the site untouched.
		await turn(open, "I looked again.");
		await finished("I looked again.");
		refs = await fields();
		await turn(
			[{ name: "browser_click", args: { element: "Save", target: refs.save } }],
			"I did not save it."
		);
		await expect(card).toBeVisible({ timeout: 90_000 });
		await chat.getByRole("button", { name: "Deny" }).click();
		await finished("I did not save it.");
		expect(target.posts).toEqual(["/save note=hello"]);

		// 5. The user's own tab is neither listed nor reachable.
		await turn(
			[
				{ name: "browser_tabs", args: { action: "list" } },
				{ name: "browser_tabs", args: { action: "select", index: 1 } },
				{ name: "browser_snapshot", args: {} },
			],
			"Those are all my tabs."
		);
		await finished("Those are all my tabs.");
		const [list, select, after] = (await toolResults(mockOpenAI, conversation)).slice(-3);
		expect(list.content).toContain("Contact form");
		expect(list.content).not.toContain("Private notes");
		expect(list.content).not.toContain("/private");
		expect(select.content).toMatch(/not found|no tab/i);
		expect(after.content).not.toContain("Private notes");
		await expect(own.getByRole("heading")).toHaveText("Private notes");
		for (const url of (await groups())[0].urls) expect(url).not.toContain("/private");

		// The user presses Cancel on the debugging bar while a card is open: it closes by itself in
		// every view of the chat, nothing runs, and the assistant is told why.
		await turn(open, "I looked once more.");
		await finished("I looked once more.");
		refs = await fields();
		await turn(
			[{ name: "browser_click", args: { element: "Save", target: refs.save } }],
			"You stopped me, so I did not save it."
		);
		await expect(card).toBeVisible({ timeout: 90_000 });
		// The second view is the Resources tab, left in the background: after a tab is opened over
		// the panel, clicks no longer arrive in the page it frames.
		const elsewhere = resources;
		await elsewhere.goto(`${cerea}/conversation/${conversation}`);
		await expect(elsewhere.getByTestId("browse-approval")).toBeVisible({ timeout: 30_000 });
		const asked = await db
			.collection("mcpElicitations")
			.findOne({ status: "pending" }, { projection: { elicitationId: 1 } });
		// The bar cannot be clicked by a test; this is the event it raises (as in the extension's own).
		await (
			await worker()
		).evaluate(async () => {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const chrome = (globalThis as any).chrome;
			const [group] = await chrome.tabGroups.query({});
			const [tab] = await chrome.tabs.query({ groupId: group.id });
			chrome.debugger.onDetach.dispatch({ tabId: tab.id }, "canceled_by_user");
		});
		await finished("You stopped me, so I did not save it.");
		const closed = async (view: Page | FrameLocator) => {
			await expect(view.getByTestId("browse-approval")).toHaveCount(0);
			const reply = view.locator('[data-message-role="assistant"]').last();
			await expect(reply).toContainText("Stopped waiting");
			await expect(reply).not.toContainText(/Allowed|Denied/);
		};
		await closed(chat);
		await closed(elsewhere);
		await elsewhere.reload();
		await expect(elsewhere.locator('html[data-hydrated="true"]')).toBeAttached();
		await closed(elsewhere);
		await shot(elsewhere, "approval-stopped");
		const late = await elsewhere.request.post(`${cerea}/conversation/${conversation}/elicitation`, {
			headers: { origin: cerea, accept: "application/json" },
			data: {
				elicitationId: asked?.elicitationId,
				action: "accept",
				content: { scope: "once" },
			},
		});
		expect(late.status()).toBe(409);
		await elsewhere.goto(`${cerea}/resources?tab=mcp`);
		expect((await toolResults(mockOpenAI, conversation)).at(-1)?.content).toContain(STOPPED_DETAIL);
		expect(target.posts).toEqual(["/save note=hello"]);

		// Resume in the side panel, and the browser is the assistant's again.
		await panel.bringToFront();
		await panel.click("#resume");
		await expect(panel.locator("#stopped-bar")).toBeHidden();
		await turn(open, "I can see it again.");
		await finished("I can see it again.");
		refs = await fields();
		await turn(
			[{ name: "browser_click", args: { element: "Save", target: refs.save } }],
			"Saved after all."
		);
		await expect(card).toBeVisible({ timeout: 90_000 });
		await chat.getByRole("button", { name: "Allow this action" }).click();
		await finished("Saved after all.");
		await expect.poll(() => target.posts).toEqual(["/save note=hello", "/save note="]);

		// The page is reloaded while a card waits, then the user stops the turn there.
		await turn(
			[{ name: "browser_click", args: { element: "Save", target: refs.save } }],
			"Never sent."
		);
		await expect(card).toBeVisible({ timeout: 90_000 });
		await elsewhere.bringToFront();
		await elsewhere.goto(`${cerea}/conversation/${conversation}`);
		await elsewhere.reload();
		await expect(elsewhere.locator('html[data-hydrated="true"]')).toBeAttached();
		await expect(elsewhere.getByRole("button", { name: "Allow this action" })).toBeVisible({
			timeout: 30_000,
		});
		await elsewhere.locator(".stop-generating-btn").click();
		await expect(elsewhere.getByTestId("browse-approval")).toHaveCount(0);
		await expect(elsewhere.locator('[data-message-role="assistant"]').last()).toContainText(
			"Cancelled with the response"
		);
		await expect(chat.getByTestId("browse-approval")).toHaveCount(0);
		expect(target.posts).toEqual(["/save note=hello", "/save note="]);
		await elsewhere.goto(`${cerea}/resources?tab=mcp`);

		// 6. Signing out and in again is the same browser in Cerea, its switch still on.
		const signOut = async () => {
			await panel.bringToFront();
			await panel.click("#menu-button");
			await panel.click("#sign-out");
			await expect(panel.locator("#view-signin")).toBeVisible();
		};
		const signIn = async () => {
			await panel.bringToFront();
			const tab = context.waitForEvent("page");
			await panel.click("#sign-in");
			const page = await tab;
			await page.getByRole("button", { name: "Approve" }).click();
			await expect(panel.locator("#status")).toHaveText("Connected", { timeout: 30_000 });
			await page.close();
		};
		await signOut();
		await signIn();
		await resources.bringToFront();
		await resources.reload();
		await expect(machine).toHaveCount(1);
		await expect(machine).toContainText("Connected");
		await expect(use).toHaveAttribute("aria-checked", "true");

		// 7. Signing out takes the browser offline; removing it in Cerea signs the extension out.
		await panel.bringToFront();
		await panel.click("#menu-button");
		await panel.click("#sign-out");
		await expect(panel.locator("#view-signin")).toBeVisible();
		await resources.bringToFront();
		await resources.reload();
		await expect(machine).toContainText("Offline");
		resources.on("dialog", (dialog) => void dialog.accept());
		await machine.getByTestId("local-machine-revoke").click();
		await expect(machine).toHaveCount(0);

		// The removed browser's id is refused; the same sign-in carries on with a new one.
		await signIn();
		await resources.bringToFront();
		await resources.reload();
		await expect(machine).toHaveCount(1);
		await expect(machine).toContainText("Connected");
		await machine.getByTestId("local-machine-revoke").click();
		await expect(machine).toHaveCount(0);
		await panel.bringToFront();
		await expect(panel.locator("#view-signin")).toBeVisible({ timeout: 30_000 });
		await expect(panel.locator("#view-signin .error")).toContainText("Cerea removed this browser");
	});
});

test.describe("the browser extension downloaded from Cerea", () => {
	test.skip(({ browserName }) => browserName !== "chromium", "an extension needs Chromium");
	test.describe.configure({ timeout: 200_000 });

	let app: { url: string; child: ChildProcess } | null = null;
	let context: BrowserContext | null = null;
	let tmp = "";

	test.afterEach(async () => {
		await context?.close();
		if (tmp) rmSync(tmp, { recursive: true, force: true });
		if (app) await stopTree(app.child);
		context = null;
		app = null;
		tmp = "";
	});

	test("Download the extension, unzip it, and load that folder", async ({ db, page }) => {
		app = await startApp();
		const secret = randomUUID();
		await seedSettings(db, sessionIdFromSecret(secret));
		await seedUser(db, sessionIdFromSecret(secret), `e2e-nowake-${randomUUID()}`);
		await page
			.context()
			.addCookies([
				{ name: SESSION_COOKIE_NAME, value: secret, url: app.url, httpOnly: true, sameSite: "Lax" },
			]);
		await page.goto(`${app.url}/resources?tab=mcp`);
		const downloading = page.waitForEvent("download");
		await page.getByRole("link", { name: "Download the extension" }).click();
		const download = await downloading;
		expect(download.suggestedFilename()).toBe("cerea-browser-extension.zip");

		tmp = mkdtempSync(join(tmpdir(), "cerea-ext-dl-"));
		const folder = join(tmp, "cerea-browser-extension");
		const files = unzipSync(readFileSync(await download.path()));
		for (const [name, bytes] of Object.entries(files)) {
			// As the production build serves them: the very bytes of extension/.
			expect(
				Buffer.from(bytes).equals(readFileSync(join("extension", name))),
				`${name} is not the file in extension/`
			).toBe(true);
			mkdirSync(dirname(join(folder, name)), { recursive: true });
			writeFileSync(join(folder, name), bytes);
		}

		const executablePath =
			process.env.CHROMIUM_PATH ||
			(existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined);
		context = await chromium.launchPersistentContext(join(tmp, "profile"), {
			executablePath,
			channel: executablePath ? undefined : "chromium",
			headless: false,
			args: [
				"--headless=new",
				`--disable-extensions-except=${folder}`,
				`--load-extension=${folder}`,
				"--no-sandbox",
			],
			ignoreDefaultArgs: ["--disable-extensions"],
		});
		const panel = await context.newPage();
		await panel.goto(`${EXTENSION}/panel.html`);
		await expect(panel.locator("#view-setup")).toBeVisible();
		await expect(panel.locator("#address")).toBeVisible();
		expect(await panel.evaluate("chrome.runtime.id")).toBe(BROWSER_EXTENSION_ID);
	});
});
