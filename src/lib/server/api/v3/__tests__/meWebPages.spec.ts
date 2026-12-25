/** `me.webPages`: the links to the administration pages and the console, which grant nothing. */
import { afterEach, describe, expect, it, vi } from "vitest";

const env: { CHAT_CONSOLE_ENABLED: boolean } = { CHAT_CONSOLE_ENABLED: true };
const gateway = vi.fn();
const consoleAllowed = vi.fn();

vi.mock("#lib/utils/base.ts", () => ({ base: "/chat" }));
vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) =>
				key === "CHAT_CONSOLE_ENABLED" ? env.CHAT_CONSOLE_ENABLED : Reflect.get(target, key),
		}),
	};
});
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: gateway,
}));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	consoleAllowedFor: consoleAllowed,
}));

// An app's sign-in carries the grant's access token to the gateway.
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	accessTokenFor: async () => ({ value: "t", expiresAt: new Date(Date.now() + 3_600_000) }),
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { apiWebPages } = await import("../me.ts");
const { testCaller } = await import("./appCaller.ts");
const { GET } = await import("../../../../../routes/api/v3/me/+server.ts");

const valid = (isAdmin: boolean) => ({
	kind: "valid",
	isAdmin,
	groups: [],
	capabilities: "absent",
});
const ADMINISTRATION = "https://vitest.invalid/chat/admin";
const CONSOLE = "https://vitest.invalid/console";
const locals = { sessionId: "s", token: "t" } as App.Locals;
const pages = () => apiWebPages(locals, "http://elsewhere.invalid");

afterEach(() => {
	env.CHAT_CONSOLE_ENABLED = true;
	gateway.mockReset();
	consoleAllowed.mockReset();
});

describe("me.webPages", () => {
	it("gives an administrator both, under the public origin and the base path", async () => {
		gateway.mockResolvedValue(valid(true));
		consoleAllowed.mockResolvedValue(true);
		expect(await pages()).toEqual({ administration: ADMINISTRATION, console: CONSOLE });
	});

	it("says it to the web session and to an app's token alike", async () => {
		gateway.mockResolvedValue(valid(true));
		consoleAllowed.mockResolvedValue(true);
		const caller = await testCaller();
		const answers = [
			await caller.web(GET, "/api/v3/me", { locals: { token: "t" } }),
			// Nothing overridden: what the hook finds for the app's token.
			await caller.app(GET, "/api/v3/me"),
		];
		for (const response of answers) {
			expect(response.status).toBe(200);
			expect((await response.json()).webPages).toEqual({
				administration: ADMINISTRATION,
				console: CONSOLE,
			});
		}
	});

	it("gives no administration link to another user", async () => {
		gateway.mockResolvedValue(valid(false));
		consoleAllowed.mockResolvedValue(true);
		expect(await pages()).toEqual({ administration: null, console: CONSOLE });
	});

	it.each([{ kind: "open" }, { kind: "unavailable" }, { kind: "ended" }, null])(
		"gives none when the gateway has no answer (%j)",
		async (outcome) => {
			gateway.mockResolvedValue(outcome);
			consoleAllowed.mockResolvedValue(true);
			expect((await pages()).administration).toBeNull();
		}
	);

	it("answers all the same when a check fails", async () => {
		gateway.mockRejectedValue(new Error("unreachable"));
		consoleAllowed.mockRejectedValue(new Error("unreachable"));
		expect(await pages()).toEqual({ administration: null, console: null });
	});

	it("asks nobody without a token", async () => {
		consoleAllowed.mockResolvedValue(true);
		const answer = await apiWebPages({ sessionId: "s" } as App.Locals, "http://x.invalid");
		expect(answer.administration).toBeNull();
		expect(gateway).not.toHaveBeenCalled();
	});

	it("gives no console link where the deployment has none", async () => {
		env.CHAT_CONSOLE_ENABLED = false;
		gateway.mockResolvedValue(valid(true));
		consoleAllowed.mockResolvedValue(true);
		expect(await pages()).toEqual({ administration: ADMINISTRATION, console: null });
	});

	it("gives no console link to a user it is withheld from", async () => {
		gateway.mockResolvedValue(valid(false));
		consoleAllowed.mockResolvedValue(false);
		expect((await pages()).console).toBeNull();
	});
});
