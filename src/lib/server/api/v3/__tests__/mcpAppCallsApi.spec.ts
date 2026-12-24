/**
 * A page's tool calls over `/api/v3`, through the real approval gate and connector resolution. Only
 * the MCP server is a stand-in: the mock the end-to-end tests use.
 */
import { ObjectId } from "mongodb";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { RequestHandler } from "@sveltejs/kit";

const env = vi.hoisted(() => ({ values: {} as Record<string, string> }));
vi.mock("#lib/server/config.ts", async (original) => {
	const actual = await original<typeof import("#lib/server/config.ts")>();
	return {
		...actual,
		config: new Proxy(actual.config, {
			get: (target, p: string | symbol) =>
				typeof p === "string" && p in env.values ? env.values[p] : Reflect.get(target, p),
		}),
	};
});
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/mcp/appsMode.ts", async (original) => ({
	...(await original<typeof import("#lib/server/mcp/appsMode.ts")>()),
	appsMode: () => "all",
}));

const { startMockAppsMcp, PROBE_URI } = await import("../../../../../../tests/mock-apps-mcp");
const mock = await startMockAppsMcp(0);
env.values.MCP_SERVERS = JSON.stringify([{ name: "mock", url: mock.url }]);
// The mock listens on this machine.
(await import("$env/dynamic/private")).env.MCP_ALLOW_INSECURE_URLS = "true";

const { ready } = await import("#lib/server/database.ts");
await ready;
const { collections } = await import("#lib/server/database.ts");
const { loadMcpServersOnStartup } = await import("#lib/server/mcp/registry.ts");
loadMcpServersOnStartup();
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { conversationOf, message } = await import("./apiHarness.ts");
const { storeDeliverable, MCP_APP_FILE_TOOL } =
	await import("#lib/server/execution/deliverables.ts");
const { resetPageCallLimit, PAGE_CALLS_BURST } =
	await import("#lib/server/mcp/apps/pageCallLimit.ts");
const route =
	await import("../../../../../routes/api/v3/conversations/[id]/mcp-apps/calls/+server.ts");

const CONNECTOR = "base:mock";

afterAll(() => mock.close());
afterEach(async () => {
	mock.reset();
	resetPageCallLimit();
	await cleanupTestData();
	await collections.codeExecutionOutputs.deleteMany({});
});

/** A user and their app's sign-in, one that needs no gateway to stay good. */
async function caller() {
	const made = await testCaller();
	const { accessToken } = await signIn(made.user._id, {
		boundUntil: new Date(Date.now() + 3_600_000),
	});
	const app: typeof made.app = (route, path, options = {}) =>
		made.signedOut(route, path, {
			...options,
			headers: { authorization: `Bearer ${accessToken}`, ...options.headers },
		});
	return { ...made, app };
}

type Caller = Awaited<ReturnType<typeof caller>>;

/** A chat that asks before tools run and holds a page of the connector. */
async function chat(owner: Caller) {
	const id = await conversationOf(owner as never, {
		rootMessageId: "s",
		toolApprovalOverride: "manual",
		messages: [message("s", "system", "")],
	});
	const stored = await storeDeliverable({
		conversationId: id,
		userId: owner.user._id,
		name: "mcp-app.html",
		mime: "text/html",
		bytes: Buffer.from("<p>page</p>"),
		tool: MCP_APP_FILE_TOOL,
		appPage: { connector: CONNECTOR, uri: PROBE_URI },
	});
	expect(stored.ok).toBe(true);
	return id;
}

async function call(owner: Caller, id: ObjectId, body: object = {}) {
	const res = await owner.app(
		route.POST as RequestHandler,
		`/api/v3/conversations/${id}/mcp-apps/calls`,
		{
			method: "POST",
			params: { id: id.toString() },
			body: { connector: CONNECTOR, tool: "echo_shared", arguments: { text: "a" }, ...body },
		}
	);
	return { res, body: await res.json() };
}

const ran = () => mock.calls().map((c) => c.args.text);

describe("a page's calls through the gate", () => {
	it("binds an approval to its arguments, and once is spent", async () => {
		const me = await caller();
		const id = await chat(me);

		const asked = await call(me, id);
		expect(asked.body).toMatchObject({
			status: "approval_required",
			approval: { toolName: "echo_shared" },
		});
		const approval = { id: asked.body.approval.id, choice: "once" };

		const other = await call(me, id, { arguments: { text: "b" }, approval });
		expect(other.body.code).toBe("no_longer_waiting");
		expect(ran()).toEqual([]);

		expect((await call(me, id, { approval })).body).toMatchObject({ status: "done" });
		expect((await call(me, id, { approval })).body.code).toBe("no_longer_waiting");
		expect(ran()).toEqual(["a"]);
		// The next call asks again.
		expect((await call(me, id)).body.status).toBe("approval_required");
	});

	it("takes no approval of another chat", async () => {
		const me = await caller();
		const first = await chat(me);
		const second = await chat(me);

		const asked = await call(me, first);
		const approval = { id: asked.body.approval.id, choice: "once" };

		expect((await call(me, second, { approval })).body.code).toBe("no_longer_waiting");
		expect(ran()).toEqual([]);
		expect((await call(me, first, { approval })).body.status).toBe("done");
	});

	it("says denied, and frees the waiting place", async () => {
		const me = await caller();
		const id = await chat(me);

		const asked = await call(me, id);
		const busy = await call(me, id, { arguments: { text: "b" } });
		expect(busy.body.code).toBe("limit_reached");

		const denied = await call(me, id, {
			approval: { id: asked.body.approval.id, choice: "deny" },
		});
		expect(denied.body).toEqual({ status: "denied" });
		expect((await call(me, id, { arguments: { text: "b" } })).body.status).toBe(
			"approval_required"
		);
		expect(ran()).toEqual([]);
	});

	it("says how long to wait when a page calls too fast", async () => {
		const me = await caller();
		const id = await chat(me);

		let last = await call(me, id, { tool: "echo_app" });
		for (let i = 0; i < PAGE_CALLS_BURST; i++) last = await call(me, id, { tool: "echo_app" });

		expect(last.body.code).toBe("rate_limited");
		expect(last.res.headers.get("retry-after")).toBe("1");
	});
});
