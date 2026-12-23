/**
 * A native app signs in end to end (ADR 0169, sections 5 and 6): a real browser, a real OpenID
 * provider flow and the public API, with the app's side written from the contract alone
 * (`native-client.ts`).
 *
 * The suite's app has no web sign-in, so this spec starts a second one from the same build, with its
 * own port and database and a mock provider of its own.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { MongoClient, type Db } from "mongodb";
import { expect, test, type Browser, type BrowserContextOptions, type Page } from "playwright/test";

import config from "../playwright.config.ts";
import { E2E_APP_BASE, E2E_DB_NAME, E2E_MONGO_URL } from "./fixtures.ts";
import { startMockOidc, type MockOidc } from "./mock-oidc.ts";
import { NativeClient, serverAddress, type Answer } from "./native-client.ts";

test.skip(({ browserName }) => browserName !== "chromium", "one browser is enough for this flow");

const APP_NAME = "Cerea Notes";
const DEVICE_NAME = "Test laptop";
const DB_NAME = `${E2E_DB_NAME}-signin`;
/** Where screenshots go when asked for, for looking at the pages by eye. */
const SHOTS = process.env.E2E_SCREENSHOT_DIR;

let oidc: MockOidc;
let app: ChildProcess;
let server: string;
let origin: string;
let mongo: MongoClient;
let db: Db;
let openapi: OpenApi;

const freePort = () =>
	new Promise<number>((resolve) => {
		const probe = createServer().listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as AddressInfo;
			probe.close(() => resolve(port));
		});
	});

/** The environment the suite gives its app (`playwright.config.ts`), which this one starts from. */
function suiteEnv(): Record<string, string> {
	const servers = [config.webServer].flat();
	const found = servers.find((entry) => entry?.env?.MONGODB_DB_NAME);
	if (!found?.env) throw new Error("playwright.config.ts no longer says how the app is started");
	return found.env;
}

test.beforeAll(async () => {
	oidc = await startMockOidc(0, {
		browser: { sub: "nobody", name: "Nobody", email: "nobody@example.org" },
	});
	const port = await freePort();
	origin = `http://127.0.0.1:${port}`;
	server = `${origin}${E2E_APP_BASE}`;
	mongo = await MongoClient.connect(E2E_MONGO_URL, { directConnection: true });
	db = mongo.db(DB_NAME);
	await db.dropDatabase();

	const output: string[] = [];
	app = spawn(process.execPath, ["server.js"], {
		env: {
			...process.env,
			...suiteEnv(),
			HOST: "127.0.0.1",
			PORT: String(port),
			PUBLIC_ORIGIN: origin,
			// Without a proxy in front, adapter-node would take the request for https.
			ORIGIN: origin,
			ADDRESS_HEADER: "x-e2e-address",
			MONGODB_DB_NAME: DB_NAME,
			// Cookies are per host, not per port: the suite's app must not share its cookie with this one.
			COOKIE_NAME: "app-sign-in-e2e",
			OPENID_CLIENT_ID: "cerea-e2e",
			OPENID_CLIENT_SECRET: "cerea-e2e-secret",
			OPENID_PROVIDER_URL: oidc.issuer,
			OPENID_SCOPES: "openid profile email",
			OPENID_NAME_CLAIM: "name",
			// Seals the background grant, which an app's sign-in lasts on.
			CHAT_SECRET_KEY: "app-sign-in-e2e-secret-key",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const keep = (chunk: Buffer) => output.push(chunk.toString());
	app.stdout?.on("data", keep);
	app.stderr?.on("data", keep);

	await expect
		.poll(
			async () => {
				if (app.exitCode !== null) throw new Error(`the app exited:\n${output.join("")}`);
				return fetch(`${server}/healthcheck`).then(
					(r) => r.status,
					() => 0
				);
			},
			{ timeout: 45_000, intervals: [200] }
		)
		.toBe(200);
	openapi = (await (await fetch(`${server}/api/v3/openapi.json`)).json()) as OpenApi;
});

test.afterAll(async () => {
	if (app && app.exitCode === null) {
		const gone = new Promise((resolve) => app.once("exit", resolve));
		app.kill("SIGTERM");
		const force = setTimeout(() => app.kill("SIGKILL"), 5_000);
		await gone;
		clearTimeout(force);
	}
	await mongo?.close();
	await oidc?.close();
});

// ── The contract ──────────────────────────────────────────────────────────────

interface Schema {
	$ref?: string;
	type?: string | string[];
	anyOf?: Schema[];
	oneOf?: Schema[];
	properties?: Record<string, Schema>;
	required?: string[];
	additionalProperties?: Schema | boolean;
	items?: Schema;
}

interface OpenApi {
	paths: Record<
		string,
		Record<string, { responses: Record<string, { content?: Record<string, { schema: Schema }> }> }>
	>;
	components?: { schemas?: Record<string, Schema> };
}

/** What `value` gets wrong of `schema`: types, required fields and what is inside them. */
function faults(value: unknown, schema: Schema, at: string): string[] {
	if (schema.$ref) {
		const name = schema.$ref.split("/").at(-1) ?? "";
		const found = openapi.components?.schemas?.[name];
		return found ? faults(value, found, at) : [`${at}: unknown ${schema.$ref}`];
	}
	const either = schema.anyOf ?? schema.oneOf;
	if (either) {
		return either.some((one) => faults(value, one, at).length === 0)
			? []
			: [`${at}: matches none of the choices`];
	}
	const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
	const types = [schema.type ?? []].flat();
	const fits = types.some((t) => (t === "integer" ? Number.isInteger(value) : t === kind));
	if (types.length && !fits) return [`${at}: ${kind}, not ${types.join(" or ")}`];
	if (kind === "array" && schema.items) {
		const items = schema.items;
		return (value as unknown[]).flatMap((item, i) => faults(item, items, `${at}[${i}]`));
	}
	if (kind !== "object") return [];
	const object = value as Record<string, unknown>;
	const extra = schema.additionalProperties;
	return [
		...(schema.required ?? [])
			.filter((name) => !(name in object))
			.map((name) => `${at}.${name}: missing`),
		...Object.entries(object).flatMap(([name, inner]) => {
			const known = schema.properties?.[name] ?? (typeof extra === "object" ? extra : undefined);
			return known ? faults(inner, known, `${at}.${name}`) : [];
		}),
	];
}

function expectOnContract(path: string, answer: Answer) {
	const schema = openapi.paths[path]?.get?.responses["200"]?.content?.["application/json"]?.schema;
	expect(schema, `the contract describes GET ${path}`).toBeDefined();
	expect(answer.status).toBe(200);
	expect(faults(answer.body, schema as Schema, path)).toEqual([]);
}

// ── The user's browser ────────────────────────────────────────────────────────

let users = 0;

/** A user of the provider nobody else in this run is: each test has its own. */
function newUser(authAgeS = 0) {
	users += 1;
	const sub = `app-user-${users}`;
	const user = { sub, name: `App User ${users}`, email: `${sub}@example.org`, authAgeS };
	oidc.browser = user;
	return user;
}

let browsers = 0;

/** A browser of its own address: the consent page's limit per address is not what is tested here. */
async function open(browser: Browser, options: BrowserContextOptions = {}) {
	browsers += 1;
	const context = await browser.newContext({
		...options,
		extraHTTPHeaders: { "x-e2e-address": `192.0.2.${browsers}` },
	});
	const page = await context.newPage();
	return { context, page };
}

/** The consent page of a sign-in, with the provider's page on the way when it asks. */
async function toConsent(page: Page, url: string) {
	await page.goto(url);
	const provider = page.getByRole("button", { name: "Sign in", exact: true });
	const app = page.getByTestId("app-sign-in-name");
	await expect(provider.or(app)).toBeVisible();
	if (await provider.isVisible()) await provider.click();
	await expect(app).toBeVisible();
}

async function decide(page: Page, decision: "Allow" | "Cancel") {
	await page.getByRole("button", { name: decision, exact: true }).click();
	await expect(page.getByText("You can close this window.")).toBeVisible();
}

const newClient = () => NativeClient.discover(server, APP_NAME, DEVICE_NAME);

/** A client signed in as a new user, through the browser. */
async function signedIn(page: Page, authAgeS = 0) {
	const user = newUser(authAgeS);
	const client = await newClient();
	const pending = await client.startSignIn();
	await toConsent(page, pending.url);
	await decide(page, "Allow");
	await pending.finish();
	return { user, client };
}

async function shot(page: Page, name: string, locator = page.locator("body")) {
	if (!SHOTS) return;
	mkdirSync(SHOTS, { recursive: true });
	await locator.screenshot({ path: join(SHOTS, `${name}.png`) });
}

/** Nothing wider than the window, and the app's own shell hidden behind the page. */
async function expectStandsAlone(page: Page) {
	const layout = await page.evaluate(() => {
		const card = document.querySelector("main:has([data-testid=app-sign-in-name])");
		const corners = [
			[1, 1],
			[innerWidth - 2, 1],
			[1, innerHeight - 2],
			[innerWidth - 2, innerHeight - 2],
		];
		return {
			overflow: document.documentElement.scrollWidth - innerWidth,
			cardRight: card ? card.getBoundingClientRect().right - innerWidth : 0,
			covered: corners.every(([x, y]) =>
				document.elementFromPoint(x, y)?.closest(".fixed.inset-0")
			),
		};
	});
	expect(layout.overflow).toBeLessThanOrEqual(0);
	expect(layout.cardRight).toBeLessThanOrEqual(0);
	expect(layout.covered).toBe(true);
}

// ── The address a user types ──────────────────────────────────────────────────

test("an app normalises the address before it asks and compares", () => {
	const cases = [
		["Cerea.Example.ORG", "https://cerea.example.org"],
		["https://Cerea.example.org:443/", "https://cerea.example.org"],
		[" cerea.example.org:8443/Chat// ", "https://cerea.example.org:8443/Chat"],
		["HTTP://cerea.example.org:80/chat/?from=mail#top", "http://cerea.example.org/chat"],
		["bücher.example.org", "https://xn--bcher-kva.example.org"],
		["[::1]:3000", "https://[::1]:3000"],
	];
	for (const [typed, asked] of cases) expect(serverAddress(typed), typed).toBe(asked);
	expect(() => serverAddress("ftp://cerea.example.org")).toThrow("http or https");
});

/** A server that answers discovery with `issuer`, or sends the app on to another address. */
async function stub(answer: (own: string) => { issuer?: string; location?: string }) {
	const listener = createServer((req, res) => {
		const { issuer, location } = answer(own);
		if (location && req.url?.startsWith("/chat/")) {
			res.writeHead(301, { location }).end();
			return;
		}
		res.writeHead(200, { "content-type": "application/json", connection: "close" });
		res.end(JSON.stringify({ issuer, signIn: { available: true } }));
	});
	await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
	const own = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
	return { own, close: () => listener.close() };
}

test("an address typed another way finds the same server", async () => {
	const honest = await stub((own) => ({ issuer: `${own}/chat` }));
	const typed = `${honest.own.replace("http", "HTTP")}/chat/?x=1`;
	const client = await NativeClient.discover(typed, APP_NAME, DEVICE_NAME);
	expect(client.server).toBe(`${honest.own}/chat`);
	honest.close();
});

test("a redirect to another address does not make its issuer the one asked", async () => {
	// As a redirect from http to https would: the answer comes from somewhere else than was asked.
	const elsewhere = await stub((own) => ({ issuer: `${own}/chat` }));
	const asked = await stub(() => ({ location: `${elsewhere.own}/api/v3/discovery` }));
	await expect(NativeClient.discover(`${asked.own}/chat`, APP_NAME, DEVICE_NAME)).rejects.toThrow(
		"issuer is not the address asked"
	);
	asked.close();
	elsewhere.close();
});

// ── Scenarios ─────────────────────────────────────────────────────────────────

test("@smoke a signed-out user signs in at the provider, allows the app, and the app gets me", async ({
	browser,
}) => {
	const user = newUser();
	const client = await newClient();
	expectOnContract("/api/v3/discovery", client.discoveryAnswer);
	expect(client.discoveryAnswer.cookies).toEqual([]);
	expect(client.discovery.issuer).toBe(server);

	const { context, page } = await open(browser);
	const pending = await client.startSignIn();
	await page.goto(pending.url);
	await expect(page).toHaveURL(new RegExp(`^${oidc.issuer}/authorize`));
	await page.getByRole("button", { name: "Sign in", exact: true }).click();

	await expect(page.getByRole("heading", { name: "Connect an app" })).toBeVisible();
	await expect(page.getByTestId("app-sign-in-name")).toHaveText(APP_NAME);
	await expect(page.getByTestId("app-sign-in-device")).toHaveText(DEVICE_NAME);
	await expect(page.getByText("Given by the app, not verified by Cerea")).toHaveCount(2);
	await expect(page.getByText(pending.redirectUri, { exact: true })).toBeVisible();
	await expect(page.getByText("If you allow it, the app acts as you")).toBeVisible();
	await expect(page.getByText(user.email)).toBeVisible();
	await expectStandsAlone(page);

	await decide(page, "Allow");
	const tokens = await pending.finish();
	expect(tokens.token_type).toBe("Bearer");
	expect(tokens.access_token).toMatch(/^cerea_at_/);
	expect(tokens.refresh_token).toMatch(/^cerea_rt_/);

	// An administrator of the web interface is not one through an app.
	await db.collection("users").updateOne({ email: user.email }, { $set: { isAdmin: true } });
	const me = await client.me();
	expectOnContract("/api/v3/me", me);
	expect(me.cookies).toEqual([]);
	expect(me.body.user).toMatchObject({ email: user.email, name: user.name });
	expect(me.body.client).toEqual({ kind: "app", appName: APP_NAME, deviceName: DEVICE_NAME });
	const adminFields = JSON.stringify(me.body).match(/"[^"]*admin[^"]*":true/gi);
	expect(adminFields).toBeNull();
	await context.close();
});

test("a browser that returns from the provider twice ends up signed in", async ({ browser }) => {
	const user = newUser();
	const { context, page } = await open(browser);
	const statuses: number[] = [];
	page.on("response", (res) => {
		if (res.url().includes("/login/callback")) statuses.push(res.status());
	});
	// The same return, sent once more just before the page's own: that one finds the code spent.
	await page.route(
		/\/login\/callback\?/,
		async (route) => {
			const headers = await route.request().allHeaders();
			const first = await fetch(route.request().url(), { headers, redirect: "manual" });
			expect(first.status).toBe(302);
			await context.addCookies(
				first.headers.getSetCookie().flatMap((line) => {
					const [, name, value] = /^([^=]+)=([^;]+)/.exec(line) ?? [];
					return name === "app-sign-in-e2e" ? [{ name, value, url: origin }] : [];
				})
			);
			await route.continue({ headers });
		},
		{ times: 1 }
	);
	await page.goto(`${server}/login?offline=1&next=${E2E_APP_BASE}/settings/connected-apps`);
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(page).toHaveURL(/\/settings\/connected-apps$/);
	expect(statuses).toEqual([302]);
	expect(await db.collection("users").countDocuments({ email: user.email })).toBe(1);
	await context.close();
});

test("Cancel sends the app access_denied and no code", async ({ browser }) => {
	newUser();
	const client = await newClient();
	const { context, page } = await open(browser);
	const pending = await client.startSignIn();
	await toConsent(page, pending.url);
	await decide(page, "Cancel");
	const answer = await pending.callback;
	expect(answer.get("error")).toBe("access_denied");
	expect(answer.has("code")).toBe(false);
	await expect(pending.finish()).rejects.toThrow("access_denied");
	await context.close();
});

test("refresh rotates the tokens, and spent ones are refused", async ({ browser }) => {
	const { context, page } = await open(browser);
	const { client } = await signedIn(page);
	const first = client.held();

	expect((await client.refresh()).status).toBe(200);
	const second = client.held();
	expect(second.sign_in_id).toBe(first.sign_in_id);
	expect(second.refresh_token).not.toBe(first.refresh_token);
	const old = await client.me(first.access_token);
	expect(old.status).toBe(401);
	expect(old.body.code).toBe("invalid_token");

	// A lost answer: the previous token, at once and with the new pair unused, gets another pair.
	const retried = await client.refresh(first.refresh_token);
	expect(retried.status).toBe(200);
	const third = client.held();
	expect((await client.me(second.access_token)).status).toBe(401);

	// The same token late, here as if 31 seconds had passed, ends the whole sign-in.
	expect((await client.refresh()).status).toBe(200);
	const fourth = client.held();
	await db
		.collection("appSignIns")
		.updateMany({ revokedAt: { $exists: false } }, [
			{ $set: { rotatedAt: { $subtract: ["$rotatedAt", 31_000] } } },
		]);
	const late = await client.refresh(third.refresh_token);
	expect(late.status).toBe(400);
	expect(late.body.error).toBe("invalid_grant");
	expect((await client.me(fourth.access_token)).status).toBe(401);
	expect((await client.refresh(fourth.refresh_token)).body.error).toBe("invalid_grant");
	await context.close();
});

test("the app can end its own sign-in", async ({ browser }) => {
	const { context, page } = await open(browser);
	const { client } = await signedIn(page);
	expect((await client.revoke()).status).toBe(200);
	expect((await client.me()).status).toBe(401);
	expect((await client.refresh()).body.error).toBe("invalid_grant");
	await context.close();
});

test("Settings lists the app, and Remove signs it out at once", async ({ browser }) => {
	const { context, page } = await open(browser, { viewport: { width: 1280, height: 900 } });
	const { client } = await signedIn(page);
	expect((await client.me()).status).toBe(200);

	await page.goto(`${server}/settings/application`);
	const section = page.getByTestId("connected-apps");
	const row = section.getByTestId("connected-app");
	await expect(row).toContainText(APP_NAME);
	await expect(row).toContainText(DEVICE_NAME);
	await section.scrollIntoViewIfNeeded();
	if (SHOTS) {
		const sharp = await open(browser, {
			storageState: await context.storageState(),
			deviceScaleFactor: 2,
		});
		await sharp.page.goto(`${server}/settings/application`);
		const copy = sharp.page.getByTestId("connected-apps");
		await expect(copy.getByTestId("connected-app")).toBeVisible();
		await shot(sharp.page, "connected-apps", copy);
		await sharp.context.close();
	}

	await row.getByRole("button", { name: "Remove" }).click();
	await expect(page.getByRole("heading", { name: `Remove ${APP_NAME}?` })).toBeVisible();
	await expect(page.getByText(`The app on ${DEVICE_NAME} is signed out at once.`)).toBeVisible();
	await page.getByTestId("connected-app-confirm").click();
	await expect(section.getByText("No apps are connected.")).toBeVisible();
	expect((await client.me()).status).toBe(401);
	expect((await client.refresh()).body.error).toBe("invalid_grant");
	await context.close();
});

test("max_age on an old sign-in makes the provider ask again, and renews the tokens", async ({
	browser,
}) => {
	const { context, page } = await open(browser);
	// The provider's own session is an hour old.
	const { client } = await signedIn(page, 3600);
	const before = client.held();
	const asked = oidc.authorizations.length;

	const pending = await client.startSignIn({ maxAge: 300, signInId: before.sign_in_id });
	await page.goto(pending.url);
	await expect(page).toHaveURL(new RegExp(`^${oidc.issuer}/authorize`));
	expect(oidc.authorizations.slice(asked).map((query) => query.get("prompt"))).toEqual(["login"]);
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(page.getByRole("heading", { name: "Sign in to an app again" })).toBeVisible();
	await expect(
		page.getByText("The app needs a recent sign-in to keep using your account.")
	).toBeVisible();
	// Until the user allows it, nothing has changed for the app.
	expect((await client.me(before.access_token)).status).toBe(200);
	await decide(page, "Allow");
	const after = await pending.finish();

	expect(after.sign_in_id).toBe(before.sign_in_id);
	expect((await client.me(before.access_token)).status).toBe(401);
	expect((await client.refresh(before.refresh_token)).body.error).toBe("invalid_grant");
	// The old refresh token did not end the renewed sign-in.
	expect((await client.me()).status).toBe(200);
	await context.close();
});

test("a renewal of a sign-in the user does not have offers the way back to the app", async ({
	browser,
}) => {
	const theirs = await open(browser);
	const { client: other } = await signedIn(theirs.page);
	const { context, page } = await open(browser);
	const { client } = await signedIn(page);

	// Another user's id and one that names nothing get the same answer.
	for (const signInId of [other.held().sign_in_id, "0".repeat(24)]) {
		const pending = await client.startSignIn({ signInId });
		await page.goto(pending.url);
		await expect(page.getByRole("alert")).toContainText("cannot be renewed");
		// The user presses it: nothing leaves the page by itself.
		expect(page.url()).toBe(pending.url);
		await page.getByRole("link", { name: "Back to the app" }).click();
		await expect(page.getByText("You can close this window.")).toBeVisible();
		const answer = await pending.callback;
		expect(answer.get("error")).toBe("invalid_request");
		expect(answer.get("error_description")).toBe("unknown_sign_in_id");
		expect(answer.has("code")).toBe(false);
		await expect(pending.finish()).rejects.toThrow("invalid_request");
	}
	await theirs.context.close();
	await context.close();
});

test("an app token is refused outside the public API", async ({ browser }) => {
	const { context, page } = await open(browser);
	const { client } = await signedIn(page);
	for (const path of ["/api/v2/user", "/api/v2/conversations", "/settings", "/"]) {
		const answer = await client.get(`${E2E_APP_BASE}${path}`);
		expect(answer.status, path).toBe(401);
		expect(answer.body.code, path).toBe("invalid_token");
		expect(answer.cookies, path).toEqual([]);
	}
	expect((await client.me()).status).toBe(200);
	await context.close();
});

test("the consent page cannot be framed, although the rest of the app can", async ({ browser }) => {
	const { context, page } = await open(browser);
	const { client } = await signedIn(page);
	const pending = await client.startSignIn();

	const headers = (await page.request.get(pending.url)).headers();
	expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
	expect(headers["x-frame-options"]).toBe("DENY");

	const src = (url: string) => url.replaceAll("&", "&amp;");
	const framer = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html" });
		res.end(
			`<!doctype html><iframe name="consent" src="${src(pending.url)}"></iframe>` +
				`<iframe name="other" src="${src(`${server}/settings/application`)}"></iframe>`
		);
	});
	await new Promise<void>((resolve) => framer.listen(0, "127.0.0.1", resolve));
	try {
		await page.goto(`http://127.0.0.1:${(framer.address() as AddressInfo).port}/`);
		// The control: ALLOW_IFRAME lets the app itself be embedded.
		await expect(page.frameLocator("[name=other]").getByTestId("connected-apps")).toBeVisible();
		await expect.poll(() => page.frame("consent")?.url() ?? "blocked").not.toContain(server);
		await expect(page.frameLocator("[name=consent]").getByRole("button")).toHaveCount(0);
	} finally {
		pending.close();
		framer.close();
		framer.closeAllConnections();
	}
	await context.close();
});

test("the consent page fits a desktop, light or dark, and a phone, and speaks Italian", async ({
	browser,
}) => {
	const user = newUser();
	const client = await newClient();
	const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
	const looks: [string, BrowserContextOptions, string][] = [
		["consent-desktop-light", { colorScheme: "light" }, "Connect an app"],
		["consent-desktop-dark", { colorScheme: "dark" }, "Connect an app"],
		["consent-phone", phone, "Connect an app"],
		["consent-phone-italian", { ...phone, locale: "it-IT" }, "Collega un'app"],
	];
	for (const [name, options, heading] of looks) {
		const { context, page } = await open(browser, { deviceScaleFactor: 2, ...options });
		const pending = await client.startSignIn();
		await toConsent(page, pending.url);
		await expect(page.getByRole("heading", { name: heading })).toBeVisible();
		await expect(page.getByText(user.email)).toBeVisible();
		await expectStandsAlone(page);
		if (options.colorScheme === "dark") {
			await expect(page.locator("html")).toHaveClass(/\bdark\b/);
		}
		await shot(page, name, page.locator("html"));
		if (options.locale === "it-IT") {
			await expect(page.locator("html")).toHaveAttribute("lang", "it");
			for (const text of ["Nome dell'app", "Nome del dispositivo", "Il tuo account"]) {
				await expect(page.getByText(text, { exact: true })).toBeVisible();
			}
			// The buttons are reachable by scrolling, and they work.
			await page.getByRole("button", { name: "Consenti" }).click();
			await expect(page.getByText("You can close this window.")).toBeVisible();
			await pending.finish();
			expect((await client.me()).status).toBe(200);
		}
		pending.close();
		await context.close();
	}
});

test("a bad return address shows an error page and redirects nowhere", async ({ browser }) => {
	const { context, page } = await open(browser);
	const { client } = await signedIn(page);
	const pending = await client.startSignIn();
	pending.close();

	for (const bad of [
		"https://example.org/callback",
		"http://localhost:5000/callback",
		"javascript:alert(1)",
	]) {
		const url = new URL(pending.url);
		url.searchParams.set("redirect_uri", bad);
		const visited: string[] = [];
		page.on("request", (request) => visited.push(request.url()));
		const response = await page.goto(url.href);
		expect(response?.request().redirectedFrom(), bad).toBeNull();
		await expect(page.getByRole("heading", { name: "The app cannot be connected" })).toBeVisible();
		await expect(page.getByRole("alert")).toContainText("sign-in request that is not valid");
		await expect(page.getByRole("button", { name: "Allow" })).toHaveCount(0);
		expect(page.url()).toBe(url.href);
		expect(
			visited.filter((seen) => !seen.startsWith(origin)),
			bad
		).toEqual([]);
		page.removeAllListeners("request");
	}
	await context.close();
});

test("the client refuses a server that names another one as its issuer", async () => {
	const other = createServer((_req, res) => {
		res.setHeader("content-type", "application/json");
		// A hostile server passing on what an honest one says of itself.
		fetch(`${server}/api/v3/discovery`)
			.then((answer) => answer.text())
			.then((body) => res.end(body));
	});
	await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
	const { port } = other.address() as AddressInfo;
	try {
		await expect(
			NativeClient.discover(`http://127.0.0.1:${port}`, "Cerea Notes", "Test laptop")
		).rejects.toThrow("issuer is not the address asked");
	} finally {
		other.close();
	}
});
