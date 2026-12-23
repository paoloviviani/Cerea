/**
 * A sign-in whose code exchange the provider refuses, above all because the browser sent the callback
 * twice: the real routes behind the real hook, a mock provider, and a cookie jar that keeps what each
 * answer sets, as a browser does.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestHandler } from "@sveltejs/kit";
import { startMockOidc } from "../../../../tests/mock-oidc.ts";

const cfg = vi.hoisted(() => ({ values: {} as Record<string, string> }));
vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) =>
				typeof key === "string" && key in cfg.values ? cfg.values[key] : Reflect.get(target, key),
		}),
	};
});

const oidc = await startMockOidc(0, {
	browser: { sub: "ada", name: "Ada", email: "ada@example.org" },
});
cfg.values = {
	OPENID_PROVIDER_URL: oidc.issuer,
	OPENID_CLIENT_ID: "cerea",
	OPENID_CLIENT_SECRET: "secret",
	OPENID_INTERNAL_URL: "",
	OPENID_NAME_CLAIM: "name",
	COOKIE_NAME: "session",
};

const { testRequest, TEST_ORIGIN } = await import("#lib/server/__tests__/testRequest.ts");
const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { logger } = await import("#lib/server/logger.ts");
const login = (await import("../+server")).GET as RequestHandler;
const callback = (await import("./+server")).GET as RequestHandler;

const warn = vi.spyOn(logger, "warn");

class Browser {
	jar = new Map<string, string>();

	get cookie() {
		return [...this.jar].map(([name, value]) => `${name}=${value}`).join("; ");
	}

	/** Sends the request with the cookies held now; what comes back is kept only by `keep`. */
	send(path: string) {
		return testRequest(path.startsWith("/login/callback") ? callback : login, {
			path,
			headers: { cookie: this.cookie },
		});
	}

	keep(res: Response) {
		for (const line of res.headers.getSetCookie()) {
			const [, name, value] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
			if (/Max-Age=0/.test(line)) this.jar.delete(name);
			else this.jar.set(name, value);
		}
		return res.headers.get("location") ?? "";
	}

	async go(path: string) {
		return this.keep(await this.send(path));
	}
}

/** The provider's page, with its button pressed: the callback it sends the browser to. */
async function atProvider(address: string) {
	expect(address.startsWith(`${oidc.issuer}/authorize`)).toBe(true);
	const res = await fetch(address, { method: "POST", redirect: "manual" });
	return (res.headers.get("location") ?? "").replace(TEST_ORIGIN, "");
}

const signedIn = async (browser: Browser) => {
	const seen: { user?: string } = {};
	await testRequest(
		async ({ locals }) => {
			seen.user = locals.user?.name;
			return new Response();
		},
		{ path: "/", routeId: "/", headers: { cookie: browser.cookie } }
	);
	return seen.user;
};

async function clear() {
	await cleanupTestData();
	await collections.users.deleteMany({});
	await collections.sessions.deleteMany({});
}

beforeEach(async () => {
	warn.mockClear();
	await clear();
});

afterAll(async () => {
	await clear();
	await oidc.close();
});

describe("a callback sent twice with the same code", () => {
	it.each(["first", "last"])(
		"goes on to the app when the refused answer comes %s",
		async (refusedComes) => {
			const browser = new Browser();
			// `offline=1`: the extra round for background access is not what is tested here.
			const back = await atProvider(await browser.go("/login?offline=1&next=/chats"));
			const answers = await Promise.all([browser.send(back), browser.send(back)]);
			expect(answers.map((a) => a.status)).toEqual([302, 302]);
			const refused = answers.find((a) => a.headers.get("location")?.includes("/login?"));
			const accepted = answers.find((a) => a !== refused);
			if (!refused || !accepted) throw new Error("one of the two is refused");
			expect(accepted.headers.get("location")).toBe("/chats");

			const order = refusedComes === "first" ? [refused, accepted] : [accepted, refused];
			for (const answer of order) browser.keep(answer);
			expect(await signedIn(browser)).toBe("Ada");

			const asked = oidc.authorizations.length;
			expect(await browser.go(refused.headers.get("location") ?? "")).toBe("/chats");
			expect(oidc.authorizations).toHaveLength(asked);
			expect(await signedIn(browser)).toBe("Ada");
			expect(browser.jar.has("hfChat-loginRetry")).toBe(false);
			expect(await collections.sessions.countDocuments({})).toBe(1);
		}
	);

	it("signs in again when the accepted answer never reached the browser", async () => {
		const browser = new Browser();
		const back = await atProvider(await browser.go("/login?offline=1&next=/chats"));
		await browser.send(back);
		const again = await browser.go(back);
		expect(again).toBe("/login?resume=1&next=%2Fchats");
		expect(await signedIn(browser)).toBeUndefined();

		const second = await atProvider(await browser.go(again));
		await browser.go(second);
		expect(await signedIn(browser)).toBe("Ada");
	});

	it("goes on to the app also when this browser has just had its one retry", async () => {
		const browser = new Browser();
		const back = await atProvider(await browser.go("/login?offline=1&next=/chats"));
		browser.jar.set("hfChat-loginRetry", "1");
		const answers = await Promise.all([browser.send(back), browser.send(back)]);
		expect(answers.map((a) => a.status)).toEqual([302, 302]);
		const refused = answers.find((a) => a.headers.get("location")?.includes("failed=1"));
		if (!refused) throw new Error("one of the two is refused");
		for (const answer of answers) browser.keep(answer);
		expect(await browser.go(refused.headers.get("location") ?? "")).toBe("/chats");
	});

	it("goes on to the app when the second comes after the first has signed in", async () => {
		const browser = new Browser();
		const back = await atProvider(await browser.go("/login?offline=1&next=/chats"));
		await browser.go(back);
		const asked = oidc.authorizations.length;
		for (let i = 0; i < 2; i++) expect(await browser.go(await browser.go(back))).toBe("/chats");
		expect(oidc.authorizations).toHaveLength(asked);
		expect(await signedIn(browser)).toBe("Ada");
	});

	it("gives another browser nothing", async () => {
		const browser = new Browser();
		const back = await atProvider(await browser.go("/login?offline=1"));
		await browser.go(back);

		const other = new Browser();
		expect(await other.go(back)).toMatch(/^\/login/);
		expect(await signedIn(other)).toBeUndefined();
	});
});

describe("a provider that keeps refusing", () => {
	it("is asked twice, then the page says so, and the log has no code", async () => {
		const browser = new Browser();
		const sent: string[] = [];
		const refuse = async (path: string) => {
			const back = await atProvider(await browser.go(path));
			const url = new URL(back, TEST_ORIGIN);
			const code = `spent-${sent.length}`;
			sent.push(code, url.searchParams.get("state") ?? "");
			url.searchParams.set("code", code);
			return browser.send(url.pathname + url.search);
		};

		const first = await refuse("/login?next=/chats");
		expect(first.status).toBe(302);
		const failed = browser.keep(await refuse(browser.keep(first)));
		const second = await browser.send(failed);
		expect(second.status).toBe(400);
		expect((await second.json()).message).toContain("Sign-in could not be completed");

		// Reloaded once the retry cookie has expired, the same address signs in afresh.
		browser.jar.delete("hfChat-loginRetry");
		expect(await browser.go(failed)).toContain(`${oidc.issuer}/authorize`);

		const lines = warn.mock.calls.filter(([, event]) => event === "oidc_code_exchange_failed");
		expect(lines.map(([fields]) => fields)).toMatchObject([
			{ error: "invalid_grant", status: 400, retried: false },
			{ error: "invalid_grant", status: 400, retried: true },
		]);
		for (const secret of sent) expect(JSON.stringify(lines)).not.toContain(secret);
	});
});
