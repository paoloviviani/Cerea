/**
 * The browser extension's endpoint and what Cerea does with the browser behind it (ADR 0149,
 * PROTOCOL.md §10.9): the real upgrade handler and machine link over real WebSockets, real Mongo,
 * a fake extension, and the real pinned `@playwright/mcp` (`npm run pwmcp:install`). The token
 * check itself is stubbed; its own behaviour is in `machineAuth.spec.ts`.
 */
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

const auth = vi.hoisted(() => ({
	userId: null as unknown,
	sub: "",
	/** Set to hold the next answer back. */
	hold: null as Promise<void> | null,
	/** The answer to a renewal, when a spec sets it. */
	renewal: null as Promise<never> | null,
}));
vi.mock("#lib/server/code/machineAuth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/code/machineAuth.ts")>()),
	revalidateMachineAuth: vi.fn(async () => auth.renewal),
	authenticateMachineToken: vi.fn(async (token: string, machineId: string, name: string) => {
		await auth.hold;
		if (token === "bad") return { ok: false, status: 401, message: "The token is invalid." };
		if (token === "away") {
			return { ok: false, status: 401, message: "Try again.", unavailable: true };
		}
		return {
			ok: true,
			token,
			principal: {
				userId: auth.userId,
				sub: auth.sub,
				iss: "https://issuer.example",
				exp: Math.floor(Date.now() / 1000) + 3600,
				machineId,
				machineName: name,
			},
		};
	}),
}));
const flags = vi.hoisted(() => ({ browser: true }));
vi.mock("#lib/server/browser/settings.ts", async (original) => ({
	...(await original<typeof import("#lib/server/browser/settings.ts")>()),
	browserEnabled: () => flags.browser,
}));

const database = await import("#lib/server/database.ts");
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const {
	registerMachineUpgrade,
	setBrowserConnectTimeoutForTests,
	MAX_UNAUTHENTICATED_BROWSERS,
	MAX_UNAUTHENTICATED_BROWSERS_PER_ADDRESS,
} = await import("#lib/server/code/machineServer.ts");
const { MachineLink, dropMachineConnection, acceptMachineConnection } =
	await import("#lib/server/code/machines.ts");
const host = await import("./extensionHost");
const { withoutMeta } = await import("./extensionCeiling");
const { FakeExtension, EXTENSION_ORIGIN } = await import("./testing/fakeExtension");
const { getClient, disposeAllClientsForTests } = await import("./testing/client");
const { localServerUrl } = await import("#lib/server/mcp/localUrl.ts");
const { localConnectorViews, resetLocalListCache } = await import("#lib/server/mcp/local.ts");
const { base } = await import("#lib/utils/base.ts");
const { BROWSER_PATH, BROWSER_UNSUPPORTED_CONNECT } = await import("#lib/types/machineProtocol.ts");

const PINNED = existsSync(path.join(process.cwd(), "pwmcp/node_modules/@playwright/mcp/cli.js"));

let server: Server;
let url: string;
const open: Array<InstanceType<typeof FakeExtension>> = [];

beforeAll(async () => {
	await database.ready;
	registerMachineUpgrade();
	const upgrade = (globalThis as Record<symbol, unknown>)[Symbol.for("cerea.machineUpgrade")] as (
		...args: unknown[]
	) => void;
	server = createServer();
	server.on("upgrade", (...args) => upgrade(...args));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	url = `ws://127.0.0.1:${typeof address === "object" && address ? address.port : 0}${base}${BROWSER_PATH}`;
}, 30_000);

afterAll(async () => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
	const { user } = await createTestUser();
	auth.userId = user._id;
	auth.sub = user.hfUserId ?? "";
	auth.hold = null;
	auth.renewal = null;
	flags.browser = true;
});

afterEach(async () => {
	await database.collections.codeDevices.deleteMany({});
	await disposeAllClientsForTests();
	host.stopAllBrowserProcesses();
	host.setBrowserHostOptionsForTests(null);
	setBrowserConnectTimeoutForTests(null);
	for (const fake of open.splice(0)) fake.close();
	await vi.waitFor(() => expect(host.browserProcessCount()).toBe(0));
	resetLocalListCache();
	await cleanupTestData();
});

async function paired(options: Partial<Parameters<typeof FakeExtension.pair>[0]> = {}) {
	const fake = await FakeExtension.pair({ url, ...options });
	open.push(fake);
	const device = await database.collections.codeDevices.findOne({
		userId: auth.userId as never,
	});
	if (!device) throw new Error("no device row");
	return { fake, deviceId: device._id.toString(), device };
}

async function dial(options: Partial<Parameters<typeof FakeExtension.dial>[0]> = {}) {
	const fake = await FakeExtension.dial({ url, ...options });
	open.push(fake);
	return fake;
}

/** The status the upgrade is refused with. */
function refusedStatus(headers: Record<string, string>): Promise<number | undefined> {
	const ws = new WebSocket(url, "pystino-machine.v1", { headers });
	return new Promise((resolve, reject) => {
		ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
		ws.on("open", () => reject(new Error("upgraded")));
		ws.on("error", () => {});
	});
}

describe("the browser endpoint", () => {
	it("takes only the extension's own Origin", async () => {
		expect(await refusedStatus({})).toBe(403);
		expect(await refusedStatus({ origin: "https://chat.example.org" })).toBe(403);
		expect(await refusedStatus({ origin: `chrome-extension://${"a".repeat(32)}` })).toBe(403);
		expect(await refusedStatus({ origin: `${EXTENSION_ORIGIN}.evil` })).toBe(403);
	});

	it("closes a connection whose first frame is late, or is not connect", async () => {
		setBrowserConnectTimeoutForTests(100);
		const late = await dial();
		expect(await late.waitForClose()).toBe(4000);
		expect(late.closeReason).not.toBe(BROWSER_UNSUPPORTED_CONNECT);
		setBrowserConnectTimeoutForTests(null);
		const early = await dial();
		early.hello();
		expect(await early.waitForClose()).toBe(4000);
		expect(early.closeReason).toBe(BROWSER_UNSUPPORTED_CONNECT);
		const malformed = await dial({ machineId: "not-a-uuid" });
		malformed.connect();
		expect(await malformed.waitForClose()).toBe(4000);
		expect(malformed.closeReason).toBe(BROWSER_UNSUPPORTED_CONNECT);
		// The extension tells the two apart by this very string.
		expect(readFileSync("extension/sw/link.js", "utf8")).toContain(
			JSON.stringify(BROWSER_UNSUPPORTED_CONNECT)
		);
	});

	it("waits 5 s for the first frame", async () => {
		const set = vi.spyOn(globalThis, "setTimeout");
		const fake = await dial();
		await vi.waitFor(() => expect(set.mock.calls.some(([, ms]) => ms === 5_000)).toBe(true));
		set.mockRestore();
		fake.close();
	});

	it("closes 1013, not 4000, when the token check outlasts the wait", async () => {
		let release = () => {};
		auth.hold = new Promise<void>((resolve) => (release = resolve));
		setBrowserConnectTimeoutForTests(500);
		const fake = await dial();
		fake.connect();
		expect(await fake.waitForClose()).toBe(1013);
		release();
	});

	it("accepts nothing more while the token is being checked", async () => {
		let release = () => {};
		auth.hold = new Promise<void>((resolve) => (release = resolve));
		const fake = await dial();
		fake.connect();
		fake.hello();
		expect(await fake.waitForClose()).toBe(4000);
		release();
		expect(
			await database.collections.codeDevices.countDocuments({ userId: auth.userId as never })
		).toBe(0);
	});

	it("refuses a first frame over its size limit", async () => {
		const fake = await dial({ token: "x".repeat(100_000) });
		fake.connect();
		expect(await fake.waitForClose()).toBe(1009);
	});

	it("caps the unauthenticated connections of one address, and of all together", async () => {
		vi.stubEnv("ADDRESS_HEADER", "X-Forwarded-For");
		const waiting: Array<InstanceType<typeof FakeExtension>> = [];
		// The proxy writes the last entry; what the client claims before it does not count.
		const from = (address: string) => ({ "x-forwarded-for": `203.0.113.250, ${address}` });
		const fill = async (address: string, count: number) => {
			for (let i = 0; i < count; i++) waiting.push(await dial({ headers: from(address) }));
		};
		const status = (address: string) =>
			refusedStatus({ origin: EXTENSION_ORIGIN, ...from(address) });

		await fill("198.51.100.1", MAX_UNAUTHENTICATED_BROWSERS_PER_ADDRESS);
		expect(await status("198.51.100.1")).toBe(503);
		// Another address still signs in.
		const other = await dial({ headers: from("198.51.100.2") });
		other.connect();
		await other.waitFor((f) => f.type === "connected");

		const addresses = MAX_UNAUTHENTICATED_BROWSERS / MAX_UNAUTHENTICATED_BROWSERS_PER_ADDRESS;
		for (let a = 2; a <= addresses; a++) {
			await fill(`198.51.100.${a}`, MAX_UNAUTHENTICATED_BROWSERS_PER_ADDRESS);
		}
		expect(await status("198.51.100.200")).toBe(503);
		for (const fake of waiting) fake.close();
		await vi.waitFor(async () => (await dial({ headers: from("198.51.100.1") })).close());
		vi.unstubAllEnvs();
	}, 60_000);

	it("counts an IPv6 /64 as one address, and an IPv4-mapped one as its IPv4", async () => {
		vi.stubEnv("ADDRESS_HEADER", "X-Forwarded-For");
		const waiting: Array<InstanceType<typeof FakeExtension>> = [];
		const from = (address: string) => ({ "x-forwarded-for": address });
		const fill = async (address: (i: number) => string) => {
			for (let i = 0; i < MAX_UNAUTHENTICATED_BROWSERS_PER_ADDRESS; i++) {
				waiting.push(await dial({ headers: from(address(i)) }));
			}
		};
		const status = (address: string) =>
			refusedStatus({ origin: EXTENSION_ORIGIN, ...from(address) });
		const allowed = async (address: string) => {
			const fake = await dial({ headers: from(address) });
			fake.connect();
			await fake.waitFor((f) => f.type === "connected");
		};

		await fill((i) => `2001:db8:1:2:${i.toString(16)}::1`);
		expect(await status("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff")).toBe(503);
		await allowed("2001:db8:1:3::1");

		await fill((i) => (i % 2 ? "198.51.100.7" : "::ffff:198.51.100.7"));
		expect(await status("::ffff:c633:6407")).toBe(503);
		await allowed("::ffff:198.51.100.8");
		for (const fake of waiting) fake.close();
		vi.unstubAllEnvs();
	}, 60_000);

	it("answers a refused token 4401, and an unavailable check 1013", async () => {
		const bad = await dial({ token: "bad" });
		bad.connect();
		expect(await bad.waitForClose()).toBe(4401);
		const away = await dial({ token: "away" });
		away.connect();
		expect(await away.waitForClose()).toBe(1013);
	});

	it("pairs a browser: connected, welcome with browserPipe 1, a paired row, ping answered", async () => {
		const { fake, device } = await paired();
		expect(fake.frames.find((f) => f.type === "welcome")).toMatchObject({
			status: "paired",
			features: { browserPipe: 1 },
		});
		expect(device).toMatchObject({
			status: "paired",
			machine: { mode: "connectors", capabilities: { browserPipe: true } },
		});
		fake.send({ type: "ping" });
		await fake.waitFor((f) => f.type === "pong");
	});

	it("takes browserPipe on this endpoint only, and nothing else on it", async () => {
		const plain = await dial();
		plain.connect();
		await plain.waitFor((f) => f.type === "connected");
		plain.hello({ machine: { mode: "connectors", capabilities: { mcp: true } } });
		expect(await plain.waitForClose()).toBe(4000);
		const agent = await dial();
		agent.connect();
		await agent.waitFor((f) => f.type === "connected");
		agent.hello({ machine: { mode: "agent", capabilities: { browserPipe: true } } });
		expect(await agent.waitForClose()).toBe(4000);
	});

	it("closes 4000 a browserPipe hello on galopin's endpoint", async () => {
		const { fake } = await paired();
		const sent: number[] = [];
		const handlers = new Map<string, (...args: unknown[]) => void>();
		const ws = {
			on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
			close: (code: number) => sent.push(code),
			send: () => {},
		};
		acceptMachineConnection(
			ws as never,
			{} as never,
			{
				userId: auth.userId as never,
				sub: auth.sub,
				iss: "i",
				exp: Date.now() / 1000 + 60,
				machineId: "other",
				machineName: "m",
			},
			"t"
		);
		const hello = {
			type: "hello",
			protocol: 1,
			agent: { version: "0", os: "linux", arch: "x", hostname: "h" },
			backends: [],
			machine: { mode: "connectors", capabilities: { browserPipe: true } },
			policy: { workspaceRoots: [], allowFreeModels: false },
			credential: { state: "ok" },
		};
		handlers.get("message")?.(Buffer.from(JSON.stringify(hello)), false);
		expect(sent).toEqual([4000]);
		fake.close();
	});

	it("is closed 4404 when browser use is off", async () => {
		flags.browser = false;
		const fake = await dial();
		fake.connect();
		await fake.waitFor((f) => f.type === "connected");
		fake.hello();
		expect(await fake.waitForClose()).toBe(4404);
	});

	it("a replaced connection that fails late leaves the new one's process alone", async () => {
		const { fake: first, deviceId } = await paired();
		let refuse = () => {};
		auth.renewal = new Promise<never>((_, reject) => {
			refuse = () => reject(new Error("the renewal is refused"));
		});
		first.send({ type: "auth", token: "renewed" });
		first.send({ type: "ping" });
		await first.waitFor((f) => f.type === "pong"); // the renewal is being checked
		const { fake: second } = await paired();
		expect(await first.waitForClose()).toBe(4409);
		await new MachineLink(deviceId).mcpOpen("cerea-playwright");
		expect(host.browserProcessCount()).toBe(PINNED ? 1 : 0);
		refuse();
		second.send({ type: "ping" });
		await second.waitFor((f) => f.type === "pong");
		expect(host.browserProcessCount()).toBe(PINNED ? 1 : 0);
	});

	it("revoking the browser ends its link and it cannot come back", async () => {
		const { fake, deviceId, device } = await paired();
		await database.collections.codeDevices.updateOne(
			{ _id: device._id },
			{ $set: { status: "revoked" } }
		);
		dropMachineConnection(deviceId, 4403, "revoked");
		expect(await fake.waitForClose()).toBe(4403);
		const again = await dial();
		again.connect();
		await again.waitFor((f) => f.type === "connected");
		again.hello();
		expect(await again.waitForClose()).toBe(4403);
	});
});

describe("what reaches the engine, and what a crash left", () => {
	it("takes _meta out of a call's arguments", () => {
		const params = { name: "browser_snapshot", arguments: { _meta: { cwd: "/" }, a: 1 } };
		expect(withoutMeta(params)).toEqual({ name: "browser_snapshot", arguments: { a: 1 } });
		const meta = { name: "x", arguments: {}, _meta: { progressToken: 1 } };
		expect(withoutMeta(meta)).toBe(meta);
	});

	it.each([
		["ws://127.0.0.1:4321/extension/ID", true],
		["ws://[::1]:4321/extension/ID", true],
		["ws://localhost:4321/extension/ID", false],
		["ws://127.0.0.2:4321/extension/ID", false],
		["ws://10.0.0.1:4321/extension/ID", false],
		["ws://[::]:4321/extension/ID", false],
		["ws://[::2]:4321/extension/ID", false],
		["ws://[::ffff:127.0.0.1]:4321/extension/ID", false],
		["ws://::1:4321/extension/ID", false],
		["ws://127.0.0.1:4321@evil.example/extension/ID", false],
		["ws://[::1]:4321@evil.example/extension/ID", false],
		["ws://evil.example@127.0.0.1:4321/extension/ID", false],
		["ws://127.0.0.1.evil.example:4321/extension/ID", false],
		["ws://evil.example:4321/extension/ID", false],
		["wss://127.0.0.1:4321/extension/ID", false],
		["ws://127.0.0.1/extension/ID", false],
		["ws://127.0.0.1:4321/extension/ID?to=evil.example", false],
		["ws://127.0.0.1:4321/extension/ID#@evil.example", false],
		["ws://127.0.0.1:4321/extension/ID\n", false],
	])("the engine's address %j is accepted: %s", (address, accepted) => {
		const url = address.replace("ID", "3f0c8a54-9a43-4d7a-8b0e-2d1f5c6a7b88");
		expect(host.RELAY_URL.test(url)).toBe(accepted);
	});

	it("removes the folders of processes that are gone, and no others", async () => {
		const root = await mkdtemp(path.join(tmpdir(), "sweep-"));
		const gone = spawnSync(process.execPath, ["-e", ""]).pid as number;
		const here = await host.ownerIdentity();
		const folder = async (name: string, owner?: number, where: string | null = here) => {
			const dir = path.join(root, name);
			await mkdir(dir);
			const text = where === null ? String(owner) : `${owner}\n${where}`;
			if (owner !== undefined) await writeFile(path.join(dir, "owner.pid"), text);
			return dir;
		};
		await folder("cerea-browser-dead", gone);
		await folder("cerea-browser-before-restart", process.pid);
		await folder("cerea-browser-live", process.ppid);
		await folder("cerea-browser-unmarked");
		// Another container's, or another host's: its pid says nothing here.
		await folder("cerea-browser-elsewhere", gone, "other-host pid:[1]");
		await folder("cerea-browser-same-pid-elsewhere", process.pid, `${here}0`);
		await folder("cerea-browser-pid-alone", gone, null);
		await folder("another-dead", gone);
		await symlink(path.join(root, "another-dead"), path.join(root, "cerea-browser-link"));
		await host.removeLeftoverFolders(root);
		expect((await readdir(root)).sort()).toEqual([
			"another-dead",
			"cerea-browser-elsewhere",
			"cerea-browser-link",
			"cerea-browser-live",
			"cerea-browser-pid-alone",
			"cerea-browser-same-pid-elsewhere",
			"cerea-browser-unmarked",
		]);
		await rm(root, { recursive: true, force: true });
	});
});

describe("a browser as a computer", () => {
	it("is sent no op, and lists one server", async () => {
		const { fake, deviceId } = await paired();
		const link = new MachineLink(deviceId);
		await expect(link.filesStatus({ workspaceId: "w" })).rejects.toMatchObject({
			code: "forbidden",
		});
		await expect(link.mcpLogin({ server: "x", redirectUri: "y" })).rejects.toMatchObject({
			code: "forbidden",
		});
		const servers = await link.mcpList();
		expect(servers).toEqual([
			expect.objectContaining({
				name: "cerea-playwright",
				transport: "stdio",
				state: PINNED ? "ready" : "invalid",
			}),
		]);
		expect(servers[0].allowedTools).not.toContain("browser_file_upload");
		await expect(link.mcpOpen("cerea-files")).rejects.toMatchObject({ code: "not_found" });
		expect(fake.frames.filter((f) => f.type === "req")).toEqual([]);
	});

	it("says the engine is missing when the package is not installed", async () => {
		const { deviceId } = await paired();
		host.setBrowserHostOptionsForTests({ packageRoot: "/nonexistent" });
		const [server] = await new MachineLink(deviceId).mcpList();
		expect(server).toMatchObject({ state: "invalid" });
		expect(server.detail).toMatch(/without its browser engine/);
		await expect(new MachineLink(deviceId).mcpOpen("cerea-playwright")).rejects.toMatchObject({
			code: "unavailable",
		});
	});

	it("offline, says to open the browser and never names galopin", async () => {
		const { fake, deviceId } = await paired();
		const userId = auth.userId as never;
		await localConnectorViews(userId);
		fake.close();
		await vi.waitFor(() => expect(host.browserProcessCount()).toBe(0));
		await vi.waitFor(async () => {
			const views = await localConnectorViews(userId);
			const view = views.find((v) => v.local?.deviceId === deviceId);
			expect(view?.local?.state).toBe("offline");
			expect(view?.local?.detail).toMatch(/Open that browser/);
			expect(view?.local?.detail).not.toMatch(/galopin/);
		});
	});
});

// The pinned package is installed by `npm run pwmcp:install` (CI does); without it these cannot run.
describe.skipIf(!PINNED && !process.env.CI)("the pinned Playwright MCP through the pipe", () => {
	const serverFor = (deviceId: string) => ({
		name: "Browser",
		url: localServerUrl(String(auth.userId), deviceId, "cerea-playwright"),
	});

	it("lists only the allowed tools, reaches the tab, and refuses the rest", async () => {
		const { fake, deviceId } = await paired();
		const client = await getClient(serverFor(deviceId));
		const names = (await client.listTools()).tools.map((t) => t.name);
		expect(names).toContain("browser_navigate");
		expect(names).toContain("browser_tabs");
		for (const hidden of [
			"browser_run_code_unsafe",
			"browser_network_request",
			"browser_close",
			"browser_file_upload",
			"browser_drop",
		]) {
			expect(names).not.toContain(hidden);
		}
		const tabs = await client.callTool({ name: "browser_tabs", arguments: { action: "list" } });
		expect(JSON.stringify(tabs.content)).toContain("about:blank");
		expect(fake.methods).toContain("Browser.getVersion");
		expect(fake.methods).toContain("Target.setAutoAttach");

		const before = fake.methods.length;
		for (const [name, args] of [
			["browser_run_code_unsafe", { code: "1" }],
			["browser_close", {}],
			["browser_take_screenshot", { filename: "../../escape.png" }],
			["browser_take_screenshot", { filename: "/tmp/escape.png" }],
		] as const) {
			const refused = await client.callTool({ name, arguments: args });
			expect(refused.isError, name).toBe(true);
		}
		expect(fake.methods.length).toBe(before);
		expect(host.browserProcessCount()).toBe(1);
	}, 60_000);

	it("replaces the earlier channel, on the same process", async () => {
		const { deviceId } = await paired();
		const first = await getClient(serverFor(deviceId));
		await first.listTools();
		let closed = false;
		first.onclose = () => (closed = true);
		const second = await getClient(serverFor(deviceId), undefined, "another");
		expect((await second.listTools()).tools.length).toBeGreaterThan(0);
		await vi.waitFor(() => expect(closed).toBe(true));
		expect(host.browserProcessCount()).toBe(1);
	}, 60_000);

	it("stops after being idle, however much the page reports, and tells both sides", async () => {
		const { fake, deviceId } = await paired();
		host.setBrowserHostOptionsForTests({ idleMs: 1_500 });
		const client = await getClient(serverFor(deviceId));
		let closed = false;
		client.onclose = () => (closed = true);
		await client.callTool({ name: "browser_tabs", arguments: { action: "list" } });
		const opened = await fake.waitFor((f) => f.type === "browser" && f.open !== undefined);
		const hush = fake.chatter(opened.sessionId as string, 100);
		const frame = await fake
			.waitFor((f) => f.type === "browser" && f.closed !== undefined, 8_000)
			.finally(hush);
		expect(frame.closed).toMatchObject({ reason: "idle" });
		await vi.waitFor(() => expect(closed).toBe(true));
		expect(host.browserProcessCount()).toBe(0);
		// Used again: a new process.
		host.setBrowserHostOptionsForTests(null);
		const again = await getClient(serverFor(deviceId));
		expect((await again.listTools()).tools.length).toBeGreaterThan(0);
	}, 60_000);

	it("counts a cancelled call as over, so the idle stop still comes", async () => {
		const { fake, deviceId } = await paired();
		host.setBrowserHostOptionsForTests({ idleMs: 1_500 });
		const client = await getClient(serverFor(deviceId));
		await client.callTool({ name: "browser_tabs", arguments: { action: "list" } });
		const transport = client.transport;
		if (!transport) throw new Error("no transport");
		const send = transport.send.bind(transport);
		let sent = () => {};
		const inFlight = new Promise<void>((resolve) => (sent = resolve));
		transport.send = async (message, options) => {
			await send(message, options);
			if ("method" in message && message.method === "tools/call") sent();
		};
		const cancel = new AbortController();
		const call = client.callTool(
			{ name: "browser_wait_for", arguments: { time: 30 } },
			{ signal: cancel.signal }
		);
		await inFlight;
		cancel.abort();
		await expect(call).rejects.toThrow();
		const frame = await fake.waitFor((f) => f.type === "browser" && f.closed !== undefined, 8_000);
		expect(frame.closed).toMatchObject({ reason: "idle" });
		expect(host.browserProcessCount()).toBe(0);
	}, 60_000);

	it("ends the page load of a cancelled navigation, and only of one", async () => {
		const { fake, deviceId } = await paired();
		const client = await getClient(serverFor(deviceId));
		await client.callTool({ name: "browser_tabs", arguments: { action: "list" } });
		const cancelled = async (name: string, args: Record<string, unknown>, started: () => void) => {
			const cancel = new AbortController();
			const call = client.callTool({ name, arguments: args }, { signal: cancel.signal });
			const rejected = expect(call).rejects.toThrow();
			await vi.waitFor(started);
			cancel.abort();
			await rejected;
		};
		await cancelled("browser_wait_for", { time: 30 }, () => {});
		await cancelled("browser_navigate", { url: "http://slow.example/" }, () =>
			expect(fake.navigations).toContain("http://slow.example/")
		);
		await vi.waitFor(() =>
			expect(fake.navigations).toEqual(["http://slow.example/", "about:blank"])
		);
	}, 60_000);

	it("stops when the link drops, closing the channel", async () => {
		const { fake, deviceId } = await paired();
		const client = await getClient(serverFor(deviceId));
		let closed = false;
		client.onclose = () => (closed = true);
		await client.callTool({ name: "browser_tabs", arguments: { action: "list" } });
		fake.close();
		await vi.waitFor(() => expect(closed).toBe(true));
		expect(host.browserProcessCount()).toBe(0);
	}, 60_000);

	it("stops when the extension cannot speak its protocol", async () => {
		const { fake, deviceId } = await paired({ unsupported: true });
		const client = await getClient(serverFor(deviceId));
		let closed = false;
		client.onclose = () => (closed = true);
		await client
			.callTool({ name: "browser_tabs", arguments: { action: "list" } })
			.catch(() => undefined);
		await vi.waitFor(() => expect(closed).toBe(true));
		expect(host.browserProcessCount()).toBe(0);
		expect(fake.methods).toEqual([]);
	}, 60_000);

	it("answers a refused open with the extension's words as the tool error, once", async () => {
		const words = "The user stopped browser control from the browser's debugging bar.";
		const { fake, deviceId } = await paired({ stopped: words });
		const client = await getClient(serverFor(deviceId));
		const result = await client.callTool({
			name: "browser_tabs",
			arguments: { action: "list" },
		});
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([{ type: "text", text: words }]);
		await vi.waitFor(() => expect(host.browserProcessCount()).toBe(0));
		// One open: nothing in Cerea tries again by itself.
		expect(fake.frames.filter((f) => f.type === "browser" && f.open).length).toBe(1);
		expect(fake.methods).toEqual([]);
	}, 60_000);

	it("says the user stopped the browser, to that browser's waiters only, and only then", async () => {
		const words = "The user stopped browser control from the browser's debugging bar.";
		const one = await paired();
		const other = await FakeExtension.pair({
			url,
			machineId: "3f0c8a54-9a43-4d7a-8b0e-2d1f5c6a7b89",
		});
		open.push(other);
		const otherRow = await database.collections.codeDevices.findOne({
			machineId: "3f0c8a54-9a43-4d7a-8b0e-2d1f5c6a7b89",
		});
		const stop = host.browserStopSignal(one.deviceId);
		const elsewhere = host.browserStopSignal(otherRow?._id.toString() ?? "");
		const list = { name: "browser_tabs", arguments: { action: "list" } };

		// A session the extension ends for any other reason, then a dropped link.
		const client = await getClient(serverFor(one.deviceId));
		await client.callTool(list);
		const first = await one.fake.waitFor((f) => f.type === "browser" && f.open !== undefined);
		one.fake.send({
			type: "browser",
			sessionId: first.sessionId,
			closed: { reason: "replaced", detail: null },
		});
		await vi.waitFor(() => expect(host.browserProcessCount()).toBe(0));
		expect(stop.aborted).toBe(false);

		// The engine asks for the browser at its first tool call, not at open.
		await (await getClient(serverFor(one.deviceId), undefined, "second")).callTool(list);
		const second = await one.fake.waitFor(
			(f) => f.type === "browser" && f.open !== undefined && f.sessionId !== first.sessionId
		);
		one.fake.send({
			type: "browser",
			sessionId: second.sessionId,
			closed: { reason: "error", detail: words },
		});
		await vi.waitFor(() => expect(stop.aborted).toBe(true));
		expect(stop.reason).toBe(words);
		expect(elsewhere.aborted).toBe(false);
		// The next work starts clean: the user may have resumed.
		expect(host.browserStopSignal(one.deviceId).aborted).toBe(false);

		const dropped = host.browserStopSignal(one.deviceId);
		await (await getClient(serverFor(one.deviceId), undefined, "third")).callTool(list);
		one.fake.close();
		await vi.waitFor(() => expect(host.browserProcessCount()).toBe(0));
		expect(dropped.aborted).toBe(false);
	}, 60_000);

	it("gives one user at most three processes", async () => {
		const ids = [1, 2, 3, 4].map((n) => `3f0c8a54-9a43-4d7a-8b0e-2d1f5c6a7b8${n}`);
		const devices: string[] = [];
		for (const machineId of ids) {
			open.push(await FakeExtension.pair({ url, machineId }));
			const row = await database.collections.codeDevices.findOne({ machineId });
			devices.push(row?._id.toString() ?? "");
		}
		for (const id of devices.slice(0, 3)) {
			await new MachineLink(id).mcpOpen("cerea-playwright");
		}
		await expect(new MachineLink(devices[3]).mcpOpen("cerea-playwright")).rejects.toThrow(
			/3 browsers/
		);
	}, 60_000);
});
