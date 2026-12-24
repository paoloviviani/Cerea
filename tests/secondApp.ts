/**
 * The suite's app has no web sign-in, so a spec for an app of the public API starts a second one from
 * the same build, with its own port and database and a mock provider of its own, and signs the app in
 * through the user's browser.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { MongoClient, type Db } from "mongodb";
import { expect, type Page } from "playwright/test";

import config from "../playwright.config.ts";
import { E2E_APP_BASE, E2E_MONGO_URL } from "./fixtures.ts";
import { startMockOidc, type MockOidc } from "./mock-oidc.ts";

export interface SecondApp {
	oidc: MockOidc;
	origin: string;
	/** The address a user types into the app: the origin and the base path. */
	server: string;
	db: Db;
	stop(): Promise<void>;
}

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

export async function startSecondApp({
	dbName,
	cookieName,
	scopes = "openid profile email",
	env = {},
}: {
	dbName: string;
	/** Cookies are per host, not per port: the suite's app must not share its cookie with this one. */
	cookieName: string;
	scopes?: string;
	env?: Record<string, string>;
}): Promise<SecondApp> {
	const oidc = await startMockOidc(0, {
		browser: { sub: "nobody", name: "Nobody", email: "nobody@example.org" },
	});
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	const server = `${origin}${E2E_APP_BASE}`;
	const mongo = await MongoClient.connect(E2E_MONGO_URL, { directConnection: true });
	const db = mongo.db(dbName);
	await db.dropDatabase();

	const output: string[] = [];
	const app = spawn(process.execPath, ["server.js"], {
		env: {
			...process.env,
			...suiteEnv(),
			HOST: "127.0.0.1",
			PORT: String(port),
			PUBLIC_ORIGIN: origin,
			// Without a proxy in front, adapter-node would take the request for https.
			ORIGIN: origin,
			MONGODB_DB_NAME: dbName,
			COOKIE_NAME: cookieName,
			OPENID_CLIENT_ID: "cerea-e2e",
			OPENID_CLIENT_SECRET: "cerea-e2e-secret",
			OPENID_PROVIDER_URL: oidc.issuer,
			OPENID_SCOPES: scopes,
			OPENID_NAME_CLAIM: "name",
			// Seals the background grant, which an app's sign-in lasts on.
			CHAT_SECRET_KEY: "second-app-e2e-secret-key",
			...env,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const keep = (chunk: Buffer) => output.push(chunk.toString());
	app.stdout?.on("data", keep);
	app.stderr?.on("data", keep);

	const stop = async () => {
		if (app.exitCode === null) {
			const gone = new Promise((resolve) => app.once("exit", resolve));
			app.kill("SIGTERM");
			const force = setTimeout(() => app.kill("SIGKILL"), 5_000);
			await gone;
			clearTimeout(force);
		}
		await mongo.close();
		await oidc.close();
	};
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
	return { oidc, origin, server, db, stop };
}

/** The consent page of a sign-in, with the provider's page on the way when it asks. */
export async function toConsent(page: Page, url: string) {
	await page.goto(url);
	const provider = page.getByRole("button", { name: "Sign in", exact: true });
	const app = page.getByTestId("app-sign-in-name");
	await expect(provider.or(app)).toBeVisible();
	if (await provider.isVisible()) await provider.click();
	await expect(app).toBeVisible();
}

export async function decide(page: Page, decision: "Allow" | "Cancel") {
	await page.getByRole("button", { name: decision, exact: true }).click();
	await expect(page.getByText("You can close this window.")).toBeVisible();
}
