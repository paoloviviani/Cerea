/**
 * Where a connector sign-in started by an app ends (ADR 0169): the small page in the system
 * browser, for a browser with no Cerea session and for the signed-in user.
 *
 * The suite's app has no web sign-in, so this spec starts a second one from the same build, with its
 * own port and database and a mock provider of its own, as `app-sign-in.spec.ts` does.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { expect, test, type BrowserContextOptions, type Page } from "playwright/test";

import config from "../playwright.config.ts";
import { E2E_APP_BASE, E2E_DB_NAME, E2E_MONGO_URL } from "./fixtures.ts";
import { startMockOidc, type MockOidc } from "./mock-oidc.ts";

test.skip(({ browserName }) => browserName !== "chromium", "one browser is enough for this flow");

const DB_NAME = `${E2E_DB_NAME}-connector-sign-in`;
/** Where screenshots go when asked for, for looking at the page by eye. */
const SHOTS = process.env.E2E_SCREENSHOT_DIR;
const USER = { sub: "connector-user", name: "Connector User", email: "connector@example.org" };

let oidc: MockOidc;
let app: ChildProcess;
let server: string;
let mongo: MongoClient;
let db: Db;

const freePort = () =>
	new Promise<number>((resolve) => {
		const probe = createServer().listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as AddressInfo;
			probe.close(() => resolve(port));
		});
	});

function suiteEnv(): Record<string, string> {
	const found = [config.webServer].flat().find((entry) => entry?.env?.MONGODB_DB_NAME);
	if (!found?.env) throw new Error("playwright.config.ts no longer says how the app is started");
	return found.env;
}

test.beforeAll(async () => {
	oidc = await startMockOidc(0, { browser: USER });
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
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
			ORIGIN: origin,
			MONGODB_DB_NAME: DB_NAME,
			// Cookies are per host, not per port.
			COOKIE_NAME: "connector-sign-in-e2e",
			OPENID_CLIENT_ID: "cerea-e2e",
			OPENID_CLIENT_SECRET: "cerea-e2e-secret",
			OPENID_PROVIDER_URL: oidc.issuer,
			OPENID_SCOPES: "openid profile email",
			OPENID_NAME_CLAIM: "name",
			CHAT_SECRET_KEY: "connector-sign-in-e2e-secret-key",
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

const shot = async (page: Page, name: string) => {
	if (!SHOTS) return;
	mkdirSync(SHOTS, { recursive: true });
	await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

const connectorId = new ObjectId();

/** A sign-in an app started, as `POST /connectors/sign-in` leaves it. */
async function pending(userId: ObjectId, state: string) {
	await db.collection("mcpOauthPending").insertOne({
		state,
		connectorId,
		userId,
		sessionId: "app:e2e",
		verifier: "v",
		next: `${E2E_APP_BASE}/mcp/signed-in`,
		createdAt: new Date(),
		expiresAt: new Date(Date.now() + 600_000),
	});
}

test("a signed-out browser is told to sign in, and then finishes", async ({ browser }) => {
	await db.collection("mcpConnectors").insertOne({
		_id: connectorId,
		scope: "deployment",
		userId: new ObjectId(),
		name: "Team notes",
		url: "https://notes.invalid/mcp",
		auth: "oauth",
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	await pending(new ObjectId(), "app.first");
	const context = await browser.newContext();
	const page = await context.newPage();

	await page.goto(`${server}/mcp/callback?state=app.first&code=c`);
	await expect(page.getByRole("heading", { name: "Not signed in" })).toBeVisible();
	await expect(page.getByRole("alert")).toContainText("not signed in to Cerea");
	expect(await db.collection("mcpOauthPending").countDocuments({ state: "app.first" })).toBe(1);
	await shot(page, "signed-out-light");

	await page.getByRole("link", { name: "Sign in to Cerea" }).click();
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	// Back at the callback, now signed in: this state was made for somebody else.
	await expect(page.getByRole("alert")).toContainText("started by a different user");
	await shot(page, "wrong-user-light");

	const user = await db.collection("users").findOne({ email: USER.email });
	await pending(user?._id as ObjectId, "app.second");
	await page.goto(`${server}/mcp/callback?state=app.second&error=access_denied`);
	await expect(page.getByRole("alert")).toContainText("cancelled or refused");
	await expect(page.getByText("Team notes")).toBeVisible();
	await expect(page.getByText("start the sign-in again")).toBeVisible();
	await shot(page, "declined-light");
	await context.close();
});

test("says which connector the user is signed in to, in every look", async ({ browser }) => {
	const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
	const looks: [string, BrowserContextOptions, string][] = [
		["done-light", { colorScheme: "light" }, "Signed in"],
		["done-dark", { colorScheme: "dark" }, "Signed in"],
		["done-phone", { ...phone }, "Signed in"],
		["done-phone-italian", { ...phone, locale: "it-IT" }, "Accesso eseguito"],
	];
	for (const [name, options, heading] of looks) {
		const context = await browser.newContext(options);
		const page = await context.newPage();
		await page.goto(`${server}/login?next=${E2E_APP_BASE}/mcp/signed-in`);
		await page.getByRole("button", { name: "Sign in", exact: true }).click();
		const user = await db.collection("users").findOne({ email: USER.email });
		await db
			.collection("mcpTokens")
			.updateOne(
				{ connectorId, userId: user?._id },
				{ $set: { accessTokenSealed: "sealed" } },
				{ upsert: true }
			);
		await page.goto(`${server}/mcp/signed-in?mcp=connected&mcpConnector=${connectorId}`);
		await expect(page.getByRole("heading", { name: heading })).toBeVisible();
		await expect(page.getByRole("status")).toContainText("Team notes");
		await shot(page, name);
		await context.close();
	}
});
