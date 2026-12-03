import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, existsSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
	defaultSpawn,
	findRuntime,
	fromCereaPage,
	MAX_CHUNK_REQUEST_CHARS,
	parsePageMessage,
	runtimeEnv,
	underBasePath,
	RUNTIME_TOOLS,
	WindowBrowser,
	isServerSessionCookie,
	openPageOf,
	windowGrantKey,
	type SessionCookie,
	type SpawnFn,
} from "../src/main/windowBrowser.ts";

const WID = "w".repeat(32);
const announce = (windowId = WID, extra: Record<string, unknown> = {}) =>
	JSON.stringify({ jsonrpc: "2.0", method: "cerea/window", params: { windowId, ...extra } });
const call = (id: string, name: string, args: unknown = {}) =>
	JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

describe("parsePageMessage", () => {
	it("accepts a call of each runtime tool, and nothing else", () => {
		for (const name of RUNTIME_TOOLS) {
			expect(parsePageMessage(call("a1", name, { x: 1 }))).toEqual({
				kind: "call",
				id: "a1",
				name,
				args: { x: 1 },
			});
		}
		for (const name of ["evaluate", "__proto__", "Snapshot", "", "snapshot ", "act;rm"]) {
			expect(parsePageMessage(call("a1", name)).kind).toBe("bad");
		}
	});
	it("refuses other methods, other shapes, and a missing id", () => {
		const bad = (m: unknown) => parsePageMessage(typeof m === "string" ? m : JSON.stringify(m));
		expect(bad({ jsonrpc: "2.0", id: "a", method: "initialize", params: {} }).kind).toBe("bad");
		expect(bad({ jsonrpc: "2.0", id: "a", method: "tools/list" }).kind).toBe("bad");
		expect(bad({ jsonrpc: "1.0", id: "a", method: "tools/call" }).kind).toBe("bad");
		expect(bad({ jsonrpc: "2.0", method: "tools/call", params: { name: "snapshot" } }).kind).toBe(
			"bad"
		);
		expect(
			bad({ jsonrpc: "2.0", id: "a b", method: "tools/call", params: { name: "diff" } }).kind
		).toBe("bad");
		expect(
			bad({ jsonrpc: "2.0", id: "a", method: "tools/call", params: { name: "act", arguments: [] } })
				.kind
		).toBe("bad");
		expect(bad("[]").kind).toBe("bad");
		expect(bad("not json").kind).toBe("bad");
		expect(parsePageMessage(42).kind).toBe("bad");
		expect(parsePageMessage({}).kind).toBe("bad");
	});
	it("caps the size of a request, and lets only file_write carry a chunk of a file", () => {
		for (const tool of ["snapshot", "open", "extract", "act", "file_read"]) {
			const huge = call("a1", tool, { pad: "x".repeat(300 * 1024) });
			expect(parsePageMessage(huge), tool).toMatchObject({ kind: "bad", why: "too large" });
		}
		// One chunk: 3 MiB of bytes as base64 is 4 MiB of text.
		const chunk = call("a2", "file_write", { data: "A".repeat(4 * 1024 * 1024) });
		expect(parsePageMessage(chunk)).toMatchObject({ kind: "call", name: "file_write" });
		const more = call("a3", "file_write", { data: "A".repeat(MAX_CHUNK_REQUEST_CHARS) });
		expect(parsePageMessage(more)).toMatchObject({ kind: "bad", why: "too large" });
		// The old way, a whole file inside act, is gone.
		const inline = call("a4", "act", { pad: "x".repeat(3_700_000) });
		expect(parsePageMessage(inline)).toMatchObject({ kind: "bad", why: "too large" });
	});
	it("relays the two file tools of the runtime", () => {
		for (const name of ["file_read", "file_write"]) {
			expect(parsePageMessage(call("b1", name, { id: "x" }))).toMatchObject({
				kind: "call",
				name,
			});
		}
	});
	it("takes the window announcement only in its exact form, and never a cookie name from the page", () => {
		expect(parsePageMessage(announce())).toEqual({ kind: "window", windowId: WID });
		// a cookie name the page adds is not part of the result: the page cannot name a cookie at all
		expect(parsePageMessage(announce(WID, { cookie: "x" }))).toEqual({
			kind: "window",
			windowId: WID,
		});
		expect(parsePageMessage(announce("short")).kind).toBe("bad");
		expect(parsePageMessage(announce("a/b".repeat(10))).kind).toBe("bad");
		expect(
			parsePageMessage(
				JSON.stringify({ jsonrpc: "2.0", method: "cerea/key", params: { key: "x" } })
			).kind
		).toBe("bad");
	});
	it("derives the grant key as the server does (one shared test vector)", () => {
		expect(windowGrantKey("session-secret-1", WID).toString("base64url")).toBe(
			"wCHTHLSWwMEgM93UlYwsthZyQDhe8mALmKvR11ee_I8"
		);
	});
	it("lists the tools the runtime lists", () => {
		const src = readFileSync(
			join(__dirname, "..", "..", "browser-runtime", "src", "contract.ts"),
			"utf8"
		);
		const block = /RUNTIME_TOOLS = \[([^\]]*)\]/.exec(src)![1];
		const names = [...block.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
		expect([...RUNTIME_TOOLS]).toEqual(names);
	});
});

describe("fromCereaPage", () => {
	const frame = { url: "https://cerea.example/chat/c/1" };
	const view = { webContents: { mainFrame: frame } };
	const ok = { view, origin: "https://cerea.example", profileActive: true };
	const e = { sender: view.webContents, senderFrame: frame };
	it("accepts the Cerea view's main frame on the profile's origin", () => {
		expect(fromCereaPage(e, ok)).toBe(true);
	});
	it("refuses another web contents (the panel, the local UI), a subframe, another origin, an inactive profile", () => {
		expect(fromCereaPage({ ...e, sender: {} }, ok)).toBe(false);
		expect(fromCereaPage({ ...e, senderFrame: { url: frame.url } }, ok)).toBe(false);
		const nav = { webContents: { mainFrame: { url: "https://idp.example/login" } } };
		expect(
			fromCereaPage(
				{ sender: nav.webContents, senderFrame: nav.webContents.mainFrame },
				{ ...ok, view: nav }
			)
		).toBe(false);
		expect(fromCereaPage({ ...e, senderFrame: null }, ok)).toBe(false);
		expect(fromCereaPage(e, { ...ok, profileActive: false })).toBe(false);
		expect(fromCereaPage(e, { ...ok, view: undefined })).toBe(false);
		expect(fromCereaPage(e, { ...ok, origin: "" })).toBe(false);
		// a look-alike origin
		const evil = { webContents: { mainFrame: { url: "https://cerea.example.evil.test/" } } };
		expect(
			fromCereaPage(
				{ sender: evil.webContents, senderFrame: evil.webContents.mainFrame },
				{ ...ok, view: evil }
			)
		).toBe(false);
	});
});

describe("base path and child environment", () => {
	const frame = { url: "https://cerea.example/chat/c/1" };
	const view = { webContents: { mainFrame: frame } };
	const e = { sender: view.webContents, senderFrame: frame };
	const ctx = { view, origin: "https://cerea.example", profileActive: true };
	it("requires the page to be under the profile's base path", () => {
		expect(fromCereaPage(e, { ...ctx, basePath: "/chat" })).toBe(true);
		expect(fromCereaPage(e, { ...ctx, basePath: "/other" })).toBe(false);
		expect(fromCereaPage(e, { ...ctx, basePath: "/cha" })).toBe(false);
		expect(underBasePath("https://x/chat", "/chat")).toBe(true);
		expect(underBasePath("https://x/chatty", "/chat")).toBe(false);
		expect(underBasePath("https://x/anything", "")).toBe(true);
	});
	it("gives the runtime child only a minimal environment", () => {
		const env = runtimeEnv({
			PATH: "/bin",
			HOME: "/h",
			LC_ALL: "C",
			NODE_OPTIONS: "--require /evil.js",
			HTTPS_PROXY: "http://evil",
			LD_PRELOAD: "/evil.so",
			ELECTRON_RUN_AS_NODE: "1",
		});
		expect(env).toEqual({ PATH: "/bin", HOME: "/h", LC_ALL: "C" });
	});
	it("spawns the runtime with that environment, so no inherited secret reaches it", async () => {
		process.env.WB_TEST_SECRET = "hunter2";
		try {
			const child = defaultSpawn(process.execPath, [
				"-e",
				"process.stdout.write(JSON.stringify(Object.keys(process.env)))",
			]);
			let out = "";
			child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
			await new Promise((r) => child.on("close", r));
			const keys = JSON.parse(out) as string[];
			expect(keys).not.toContain("WB_TEST_SECRET");
			expect(keys).toContain("PATH");
		} finally {
			delete process.env.WB_TEST_SECRET;
		}
	});
});

describe("findRuntime", () => {
	const res = mkdtempSync(join(tmpdir(), "wb-res-"));
	it("a packaged app runs only what it ships", () => {
		expect(findRuntime({ resources: res, devRoot: "/nope", packaged: true })).toBeUndefined();
		mkdirSync(join(res, "node", "bin"), { recursive: true });
		writeFileSync(join(res, "node", "bin", "node"), "");
		writeFileSync(join(res, "node", ".node-sha256"), "abc\n24.0.0\n");
		mkdirSync(join(res, "browser-runtime"), { recursive: true });
		writeFileSync(join(res, "browser-runtime", "cerea-browser.mjs"), "");
		expect(findRuntime({ resources: res, devRoot: "/nope", packaged: true })).toEqual({
			node: join(res, "node", "bin", "node"),
			script: join(res, "browser-runtime", "cerea-browser.mjs"),
		});
	});
	it("a development run falls back to the source and the Node on PATH, never an environment override when packaged", () => {
		const exists = (p: string) => p.endsWith("main.ts") || p === "/usr/bin/node";
		expect(findRuntime({ devRoot: "/r/desktop", env: { PATH: "/usr/bin" }, exists })?.script).toBe(
			"/r/desktop/../browser-runtime/src/main.ts".replace("/desktop/..", "")
		);
		expect(
			findRuntime({
				resources: "/none",
				devRoot: "/r/desktop",
				packaged: true,
				env: { CEREA_DESKTOP_NODE: "/evil/node" },
				exists: () => true,
			})
		).toBeUndefined();
	});
});

/** A fake runtime: answers MCP over its pipes, like browser-runtime does. */
function fakeSpawn(
	opts: { onCall?: (name: string, args: unknown) => unknown; hang?: boolean } = {}
) {
	const spawned: { command: string; args: string[]; child: FakeChild }[] = [];
	class FakeChild extends EventEmitter {
		stdin = new PassThrough();
		stdout = new PassThrough();
		stderr = new PassThrough();
		exitCode: number | null = null;
		killed: string[] = [];
		constructor() {
			super();
			let buf = "";
			this.stdin.on("data", (d: Buffer) => {
				buf += d.toString();
				for (;;) {
					const at = buf.indexOf("\n");
					if (at < 0) break;
					const msg = JSON.parse(buf.slice(0, at));
					buf = buf.slice(at + 1);
					if (msg.id === undefined) continue;
					if (opts.hang && msg.method === "tools/call") continue;
					const result =
						msg.method === "initialize"
							? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake" } }
							: opts.onCall
								? opts.onCall(msg.params.name, msg.params.arguments)
								: {
										content: [{ type: "text", text: "{}" }],
										structuredContent: { ok: true, tool: msg.params.name },
										leaked: "never crosses",
									};
					this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
				}
			});
		}
		kill(sig: string) {
			this.killed.push(sig);
			this.exitCode = 0;
			this.emit("exit", 0);
			return true;
		}
	}
	const spawnFn: SpawnFn = (command, args) => {
		const child = new FakeChild();
		spawned.push({ command, args, child });
		return child as never;
	};
	return { spawnFn, spawned };
}

const HOST = "cerea.example";
/** The server's own session cookie as Electron reports it: host-only, root path, HttpOnly, Secure. */
const sessionCookie = (over: Partial<SessionCookie> = {}): SessionCookie => ({
	value: "session-secret-1",
	httpOnly: true,
	secure: true,
	hostOnly: true,
	domain: HOST,
	path: "/",
	...over,
});

function make(
	over: Partial<ConstructorParameters<typeof WindowBrowser>[0]> = {},
	fakeOpts: Parameters<typeof fakeSpawn>[0] = {}
) {
	const dir = join(mkdtempSync(join(tmpdir(), "wb-dir-")), "p1");
	const sent: string[] = [];
	const fake = fakeSpawn(fakeOpts);
	const onTask = vi.fn();
	const wb = new WindowBrowser({
		dir,
		endpointFile: () => "/run/endpoint",
		runtime: { node: "/node", script: "/rt/cerea-browser.mjs" },
		cookieName: () => "hf-chat",
		readCookies: async (name) => (name === "hf-chat" ? [sessionCookie()] : []),
		https: true,
		host: HOST,
		postToPage: (j) => sent.push(j),
		onTask,
		log: () => {},
		spawnFn: fake.spawnFn,
		...over,
	});
	const next = async () => {
		const before = sent.length;
		for (let i = 0; i < 200 && sent.length === before; i++)
			await new Promise((r) => setTimeout(r, 5));
		return JSON.parse(sent[sent.length - 1]);
	};
	return { wb, dir, sent, fake, onTask, next };
}

describe("WindowBrowser", () => {
	it("starts one runtime for its profile, on the bridge's endpoint, and stops it", async () => {
		const { wb, fake } = make();
		expect(wb.available).toBe(true);
		wb.start();
		await vi.waitFor(() => expect(wb.running).toBe(true));
		expect(fake.spawned).toHaveLength(1);
		const { command, args } = fake.spawned[0];
		expect(command).toBe("/node");
		expect(args).toContain("--connect-file");
		expect(args[args.indexOf("--connect-file") + 1]).toBe("/run/endpoint");
		expect(args).toContain("--key-file");
		expect(args).not.toContain("--profile");
		await wb.dispose();
		expect(fake.spawned[0].child.killed).toEqual(["SIGTERM"]);
		expect(wb.available).toBe(false);
	});
	it("is not available without a shipped runtime or a bridge", () => {
		expect(make({ runtime: undefined }).wb.available).toBe(false);
		expect(make({ endpointFile: () => undefined }).wb.available).toBe(false);
	});
	it("relays a call and returns only the result's own fields", async () => {
		const { wb, next, onTask } = make();
		wb.start();
		wb.handleFromPage(call("c1", "snapshot"));
		const answer = await next();
		expect(answer).toEqual({
			jsonrpc: "2.0",
			id: "c1",
			result: {
				content: [{ type: "text", text: "{}" }],
				structuredContent: { ok: true, tool: "snapshot" },
			},
		});
		expect(onTask).toHaveBeenCalledTimes(1);
		await wb.dispose();
	});
	it("counts file chunks apart from other calls: a big file is many calls and none of them is refused for it", async () => {
		const { wb, sent } = make();
		wb.start();
		// Past 40 calls in a window, a snapshot is refused; 100 chunks of a file are not.
		let refused = 0;
		for (let i = 0; i < 45; i++) wb.handleFromPage(call(`s${i}`, "snapshot"));
		for (const m of sent) if (/slow down/.test(m)) refused += 1;
		expect(refused).toBeGreaterThan(0);
		const before = sent.filter((m) => /slow down/.test(m)).length;
		for (let i = 0; i < 30; i++) wb.handleFromPage(call(`r${i}`, "file_read", { id: "x" }));
		// A chunk call is refused here only for its own bucket (120), never for the 45 snapshots above.
		expect(sent.filter((m) => /slow down/.test(m)).length).toBe(before);
		await wb.dispose();
	});
	it("tells the app the task ended when the page's end_task call comes back, and not on other calls", async () => {
		const taskEnded = vi.fn();
		const { wb, next } = make({ taskEnded });
		wb.start();
		wb.handleFromPage(call("c1", "snapshot"));
		await next();
		expect(taskEnded).not.toHaveBeenCalled();
		wb.handleFromPage(call("c2", "end_task", { reason: "done" }));
		await next();
		expect(taskEnded).toHaveBeenCalledTimes(1);
		await wb.dispose();
	});
	it("tells the app the task ended also when end_task fails, since the task is over either way", async () => {
		const taskEnded = vi.fn();
		const { wb, next } = make({ taskEnded, runtime: undefined });
		wb.handleFromPage(call("c1", "end_task"));
		expect((await next()).error).toBeDefined();
		expect(taskEnded).toHaveBeenCalledTimes(1);
		await wb.dispose();
	});
	it("says another task is using the browser when its runtime was refused the panel", async () => {
		const failing = {
			onCall: () => ({
				content: [
					{ type: "text", text: "The browser panel of the Cerea desktop app is not reachable." },
				],
				isError: true,
			}),
		};
		let busy = false;
		const { wb, next } = make({ busyRefused: () => busy }, failing);
		wb.start();
		// not refused: the runtime's own error crosses as a result, as always
		wb.handleFromPage(call("c1", "snapshot"));
		expect((await next()).result.isError).toBe(true);
		busy = true;
		wb.handleFromPage(call("c2", "snapshot"));
		expect(await next()).toEqual({
			jsonrpc: "2.0",
			id: "c2",
			// `data.code` carries the machine-readable class beside the sentence.
			error: {
				code: -32000,
				message: "Another task is using this browser.",
				data: { code: "busy" },
			},
		});
		await wb.dispose();
	});
	it("takes only the server's own host-only cookie at the root path: not a parent-domain or a path cookie (a sibling host could have planted them)", async () => {
		const planted: Partial<SessionCookie>[] = [
			// Domain=example.com set from a sibling host: not host-only, and the domain is the parent's
			{ value: "KNOWN", hostOnly: false, domain: ".example.com" },
			{ value: "KNOWN", hostOnly: false, domain: HOST },
			{ value: "KNOWN", domain: "example.com" },
			// another path
			{ value: "KNOWN", path: "/chat" },
			{ value: "KNOWN", path: "" },
		];
		for (const over of planted) {
			const { wb, dir, next } = make({ readCookies: async () => [sessionCookie(over)] });
			wb.start();
			wb.handleFromPage(announce());
			wb.handleFromPage(call("c1", "snapshot"));
			await next();
			expect(existsSync(join(dir, "approval-key")), JSON.stringify(over)).toBe(false);
			await wb.dispose();
		}
		// and the server's own cookie, with the leading dot some jars report, still counts
		expect(isServerSessionCookie(sessionCookie(), HOST, true)).toBe(true);
		expect(isServerSessionCookie(sessionCookie({ domain: `.${HOST}` }), HOST, true)).toBe(true);
		expect(isServerSessionCookie(sessionCookie({ domain: "other.example" }), HOST, true)).toBe(
			false
		);
	});
	it("a key is never written after dispose, and dispose leaves no key behind", async () => {
		let release: (c: SessionCookie[]) => void = () => {};
		let asked = false;
		const jar = new Promise<SessionCookie[]>((r) => (release = r));
		const { wb, dir } = make({
			readCookies: () => ((asked = true), jar),
		});
		wb.start();
		wb.handleFromPage(announce());
		await vi.waitFor(() => expect(asked).toBe(true));
		const done = wb.dispose();
		release([sessionCookie()]);
		await done;
		await new Promise((r) => setTimeout(r, 30));
		expect(existsSync(join(dir, "approval-key"))).toBe(false);
	});
	it("only the latest window announcement writes the key, however the cookie reads finish", async () => {
		const W1 = "1".repeat(32);
		const W2 = "2".repeat(32);
		const releases: ((c: SessionCookie[]) => void)[] = [];
		const { wb, dir } = make({
			readCookies: () => new Promise<SessionCookie[]>((r) => releases.push(r)),
		});
		wb.start();
		wb.handleFromPage(announce(W1));
		await vi.waitFor(() => expect(releases).toHaveLength(1));
		wb.handleFromPage(announce(W2));
		await vi.waitFor(() => expect(releases).toHaveLength(2));
		// the newer read finishes first, the older one last
		releases[1]([sessionCookie()]);
		await vi.waitFor(() => expect(existsSync(join(dir, "approval-key"))).toBe(true));
		releases[0]([sessionCookie()]);
		await new Promise((r) => setTimeout(r, 30));
		expect(readFileSync(join(dir, "approval-key"), "utf8").trim()).toBe(
			windowGrantKey("session-secret-1", W2).toString("base64url")
		);
		await wb.dispose();
	});
	it("thins out the runtime's stderr: long lines are cut, a flood is limited", async () => {
		const logged: string[] = [];
		const { wb, fake } = make({ log: (l) => logged.push(l) });
		wb.start();
		await vi.waitFor(() => expect(fake.spawned).toHaveLength(1));
		const err = fake.spawned[0].child.stderr;
		err.write(`${"x".repeat(5000)}\n`);
		for (let i = 0; i < 500; i++) err.write(`line ${i}\n`);
		await new Promise((r) => setTimeout(r, 50));
		expect(logged.every((l) => l.length < 700)).toBe(true);
		expect(logged.length).toBeLessThan(80);
		await wb.dispose();
	});
	it("never forwards a method or tool that is not allowed, and answers the id with an error", async () => {
		const { wb, fake, next } = make();
		wb.start();
		await vi.waitFor(() => expect(wb.running).toBe(true));
		const writes: string[] = [];
		fake.spawned[0].child.stdin.on("data", (d: Buffer) => writes.push(d.toString()));
		const first = next();
		wb.handleFromPage(call("c2", "evaluate", { expression: "1" }));
		const answer = await first;
		expect(answer.error.message).toMatch(/tool not allowed/);
		const second = next();
		wb.handleFromPage(
			JSON.stringify({ jsonrpc: "2.0", id: "c3", method: "initialize", params: {} })
		);
		expect((await second).error.message).toMatch(/method not allowed/);
		expect(writes.join("")).toBe("");
		await wb.dispose();
	});
	it("derives the grant key from the session cookie, writes it 0600, and removes it when it stops", async () => {
		const { wb, dir } = make();
		wb.start();
		wb.handleFromPage(announce());
		const file = join(dir, "approval-key");
		await vi.waitFor(() => expect(existsSync(file)).toBe(true));
		expect(readFileSync(file, "utf8").trim()).toBe(
			windowGrantKey("session-secret-1", WID).toString("base64url")
		);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		await wb.dispose();
		expect(existsSync(file)).toBe(false);
	});
	it("writes no key when the cookie is not there: nothing commit-class could be approved", async () => {
		const { wb, dir, next } = make({ readCookies: async () => [] });
		wb.start();
		wb.handleFromPage(announce());
		wb.handleFromPage(call("c9", "snapshot"));
		await next();
		expect(existsSync(join(dir, "approval-key"))).toBe(false);
		await wb.dispose();
	});
	it("writes no key for a cookie that is not HttpOnly (one the page could have set), and removes an old key", async () => {
		const { wb, dir, next } = make({
			readCookies: async () => [sessionCookie({ value: "page-chosen", httpOnly: false })],
		});
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(join(dir, "approval-key"), "old");
		wb.start();
		wb.handleFromPage(announce());
		wb.handleFromPage(call("c9", "snapshot"));
		await next();
		expect(existsSync(join(dir, "approval-key"))).toBe(false);
		await wb.dispose();
	});
	it("writes no key for a non-Secure cookie on https, but accepts it on plain http", async () => {
		const plain = [sessionCookie({ value: "v", secure: false })];
		const a = make({ readCookies: async () => plain });
		a.wb.start();
		a.wb.handleFromPage(announce());
		a.wb.handleFromPage(call("c1", "snapshot"));
		await a.next();
		expect(existsSync(join(a.dir, "approval-key"))).toBe(false);
		await a.wb.dispose();
		const b = make({ readCookies: async () => plain, https: false });
		b.wb.start();
		b.wb.handleFromPage(announce());
		await vi.waitFor(() => expect(existsSync(join(b.dir, "approval-key"))).toBe(true));
		await b.wb.dispose();
	});
	it("writes no key when a second cookie of that name exists (a page-set one beside the real one)", async () => {
		const { wb, dir, next } = make({
			readCookies: async () => [
				sessionCookie({ value: "real" }),
				sessionCookie({ value: "page", httpOnly: false }),
			],
		});
		wb.start();
		wb.handleFromPage(announce());
		wb.handleFromPage(call("c9", "snapshot"));
		await next();
		expect(existsSync(join(dir, "approval-key"))).toBe(false);
		await wb.dispose();
	});
	describe("no key: a log line that says why", () => {
		it("logs why when the profile names no cookie", async () => {
			const logs: string[] = [];
			const { wb, dir } = make({ log: (l) => logs.push(l), cookieName: () => undefined });
			wb.start();
			wb.handleFromPage(announce());
			await vi.waitFor(() =>
				expect(logs).toContain(
					"[window browser] no key: no cookie name from the server's enroll.json"
				)
			);
			expect(existsSync(join(dir, "approval-key"))).toBe(false);
			await wb.dispose();
		});
		it("logs why when no cookie of that name is found", async () => {
			const logs: string[] = [];
			const { wb, dir } = make({ log: (l) => logs.push(l), readCookies: async () => [] });
			wb.start();
			wb.handleFromPage(announce());
			await vi.waitFor(() =>
				expect(logs).toContain("[window browser] no key: no cookie named hf-chat found")
			);
			expect(existsSync(join(dir, "approval-key"))).toBe(false);
			await wb.dispose();
		});
		it("logs why when a second cookie of that name exists", async () => {
			const logs: string[] = [];
			const { wb, dir } = make({
				log: (l) => logs.push(l),
				readCookies: async () => [
					sessionCookie({ value: "real" }),
					sessionCookie({ value: "page" }),
				],
			});
			wb.start();
			wb.handleFromPage(announce());
			await vi.waitFor(() =>
				expect(logs).toContain(
					"[window browser] no key: more than one cookie named hf-chat found (2)"
				)
			);
			expect(existsSync(join(dir, "approval-key"))).toBe(false);
			await wb.dispose();
		});
		it("logs which checks fail, never the cookie's value, for a cookie that does not pass", async () => {
			const logs: string[] = [];
			const { wb, dir } = make({
				log: (l) => logs.push(l),
				readCookies: async () => [
					sessionCookie({ value: "page-chosen", httpOnly: false, secure: false }),
				],
			});
			wb.start();
			wb.handleFromPage(announce());
			await vi.waitFor(() =>
				expect(logs).toContain(
					"[window browser] no key: cookie hf-chat does not pass the server-cookie check: httpOnly, secure"
				)
			);
			expect(logs.join("\n")).not.toContain("page-chosen");
			expect(existsSync(join(dir, "approval-key"))).toBe(false);
			await wb.dispose();
		});
		it("names every failing check when there are several", async () => {
			const logs: string[] = [];
			const { wb } = make({
				log: (l) => logs.push(l),
				readCookies: async () => [
					sessionCookie({
						value: "v",
						httpOnly: false,
						secure: false,
						hostOnly: false,
						domain: "other.example",
						path: "/chat",
					}),
				],
			});
			wb.start();
			wb.handleFromPage(announce());
			await vi.waitFor(() =>
				expect(logs).toContain(
					"[window browser] no key: cookie hf-chat does not pass the server-cookie check: httpOnly, secure, hostOnly, domain, path"
				)
			);
			await wb.dispose();
		});
		it("logs no no-key line when a key is written", async () => {
			const logs: string[] = [];
			const { wb, dir } = make({ log: (l) => logs.push(l) });
			wb.start();
			wb.handleFromPage(announce());
			await vi.waitFor(() => expect(existsSync(join(dir, "approval-key"))).toBe(true));
			expect(logs.filter((l) => l.includes("no key"))).toEqual([]);
			await wb.dispose();
		});
	});

	it("reads the cookie the profile named, never one the page names; none named means no key", async () => {
		const asked: string[] = [];
		const { wb, dir } = make({
			cookieName: () => "server-named",
			readCookies: async (n) => {
				asked.push(n);
				return [];
			},
		});
		wb.start();
		wb.handleFromPage(announce(WID, { cookie: "page-named" }));
		await vi.waitFor(() => expect(asked).toEqual(["server-named"]));
		await wb.dispose();
		const none = make({ cookieName: () => undefined });
		none.wb.start();
		none.wb.handleFromPage(announce());
		await new Promise((r) => setTimeout(r, 30));
		expect(existsSync(join(none.dir, "approval-key"))).toBe(false);
		await none.wb.dispose();
	});
	it("waits for a cookie name that is still being learned, then writes the key", async () => {
		let learned: (name: string) => void = () => {};
		const name = new Promise<string>((r) => (learned = r));
		const { wb, dir } = make({ cookieName: () => name });
		wb.start();
		wb.handleFromPage(announce());
		await new Promise((r) => setTimeout(r, 30));
		expect(existsSync(join(dir, "approval-key"))).toBe(false);
		learned("hf-chat");
		await vi.waitFor(() => expect(existsSync(join(dir, "approval-key"))).toBe(true));
		await wb.dispose();
	});
	it("never waits for ever on a cookie name or a cookie jar that does not answer: no key, calls go on", async () => {
		for (const stuck of [
			{ cookieName: () => new Promise<string>(() => {}) },
			{ readCookies: () => new Promise<never>(() => {}) },
		]) {
			const { wb, dir, next } = make({ ...stuck, keyWaitMs: 40 });
			wb.start();
			wb.handleFromPage(announce());
			wb.handleFromPage(call("c1", "snapshot"));
			expect((await next()).id).toBe("c1");
			expect(existsSync(join(dir, "approval-key"))).toBe(false);
			await wb.dispose();
		}
	});
	it("limits how often a page may announce a window", async () => {
		let looked = 0;
		const counted = make({
			cookieName: () => {
				looked += 1;
				return "hf-chat";
			},
		});
		for (let i = 0; i < 20; i++) counted.wb.handleFromPage(announce());
		await new Promise((r) => setTimeout(r, 50));
		expect(looked).toBe(5);
		await counted.wb.dispose();
	});
	it("removes a stale key when it starts", async () => {
		const { wb, dir } = make();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(join(dir, "approval-key"), "old");
		wb.start();
		expect(existsSync(join(dir, "approval-key"))).toBe(false);
		await wb.dispose();
	});
	it("a runtime output overflow fails the waiting calls at once and kills the child", async () => {
		const { wb, fake, next } = make({}, { hang: true });
		wb.start();
		await vi.waitFor(() => expect(wb.running).toBe(true));
		const answer = next();
		wb.handleFromPage(call("o1", "snapshot"));
		await new Promise((r) => setTimeout(r, 30));
		fake.spawned[0].child.stdout.write("x".repeat(22 * 1024 * 1024));
		const msg = await answer;
		expect(msg.error.message).toMatch(/more than the app accepts/);
		expect(fake.spawned[0].child.killed).toContain("SIGKILL");
		await wb.dispose();
	});
	it("limits how fast a page may call", async () => {
		let t = 1000;
		const { wb, sent } = make({ now: () => t });
		wb.start();
		for (let i = 0; i < 60; i++) wb.handleFromPage(call(`r${i}`, "diff"));
		await new Promise((r) => setTimeout(r, 100));
		const refused = sent
			.map((s) => JSON.parse(s))
			.filter((m) => m.error?.message.includes("Too many"));
		expect(refused.length).toBeGreaterThanOrEqual(15);
		t += 11_000;
		await wb.dispose();
	});
	it("tells the page when the runtime cannot answer, and stops restarting a runtime that keeps failing", async () => {
		const sent: string[] = [];
		let spawns = 0;
		const spawnFn: SpawnFn = () => {
			spawns += 1;
			const c = new EventEmitter() as never as {
				stdin: PassThrough;
				stdout: PassThrough;
				stderr: PassThrough;
				kill: () => boolean;
				on: EventEmitter["on"];
				emit: EventEmitter["emit"];
			};
			c.stdin = new PassThrough();
			c.stdout = new PassThrough();
			c.stderr = new PassThrough();
			c.kill = () => true;
			queueMicrotask(() => c.emit("exit", 1));
			return c as never;
		};
		const { wb } = make({ spawnFn, postToPage: (j) => sent.push(j) });
		for (let i = 0; i < 6; i++) {
			wb.handleFromPage(call(`f${i}`, "snapshot"));
			await new Promise((r) => setTimeout(r, 30));
		}
		const errors = sent.map((s) => JSON.parse(s)).filter((m) => m.error);
		expect(errors.length).toBe(6);
		expect(spawns).toBeLessThanOrEqual(3);
		expect(errors.at(-1).error.message).toMatch(/keeps stopping/);
	});
});

describe("openPageOf", () => {
	const tab = (over: Partial<{ active: boolean; url: string; title: string }> = {}) => ({
		active: true,
		url: "https://forms.example.org/apply?token=1#step",
		title: "Apply",
		...over,
	});

	it("is null while the panel is closed, whatever the tabs", () => {
		expect(openPageOf(false, [tab()])).toBeNull();
	});

	it("is null when no tab is active", () => {
		expect(openPageOf(true, [])).toBeNull();
		expect(openPageOf(true, [tab({ active: false })])).toBeNull();
	});

	it("gives the active tab's title and its address without query or fragment", () => {
		expect(openPageOf(true, [tab({ active: false, title: "Other" }), tab()])).toEqual({
			title: "Apply",
			url: "https://forms.example.org/apply",
		});
		// credentials are not part of the address either
		expect(openPageOf(true, [tab({ url: "https://u:p@host.example/a?x=1" })])).toEqual({
			title: "Apply",
			url: "https://host.example/a",
		});
	});

	it("is null for an address that is not http or https, or not an address", () => {
		expect(openPageOf(true, [tab({ url: "file:///home/u/secret.pdf" })])).toBeNull();
		expect(openPageOf(true, [tab({ url: "about:blank" })])).toBeNull();
		expect(openPageOf(true, [tab({ url: "not a url" })])).toBeNull();
	});

	it("caps the title at 300 characters", () => {
		const page = openPageOf(true, [tab({ title: "t".repeat(400) })]);
		expect(page?.title).toBe("t".repeat(300));
	});

	it("replaces a secret-looking path segment with an ellipsis", () => {
		// a token: 20+ characters of letters, digits, _ and -, with both a letter and a digit
		expect(
			openPageOf(true, [tab({ url: "https://app.example.org/reset/AbC123xyz_-Token9876/done" })])
		).toEqual({ title: "Apply", url: "https://app.example.org/reset/…/done" });
		// 32 hex characters
		expect(
			openPageOf(true, [tab({ url: "https://x.example/a/0123456789abcdef0123456789abcdef" })])?.url
		).toBe("https://x.example/a/…");
		// 20 characters, with a letter and a digit: a secret; 19 characters: not
		expect(openPageOf(true, [tab({ url: "https://x.example/abcdefghijklmnopq123" })])?.url).toBe(
			"https://x.example/…"
		);
		expect(openPageOf(true, [tab({ url: "https://x.example/abcdefghijklmnopq12" })])?.url).toBe(
			"https://x.example/abcdefghijklmnopq12"
		);
	});

	it("keeps ordinary slugs, including long ones without a digit", () => {
		const url = "https://www.example.it/rimborsi/Anagrafica.aspx/watch/abcdefghijklmnopqrstuvwxyz";
		expect(openPageOf(true, [tab({ url })])?.url).toBe(url);
	});
});

describe("WindowBrowser: the page the panel shows", () => {
	const page = { title: "Apply", url: "https://forms.example.org/apply" };
	const panelMsg = (p: unknown) =>
		JSON.stringify({ jsonrpc: "2.0", method: "cerea/panel", params: { page: p } });

	it("posts nothing before the page has announced its window", async () => {
		const { wb, sent } = make();
		wb.panel(page);
		await new Promise((r) => setTimeout(r, 10));
		expect(sent).toEqual([]);
		await wb.dispose();
	});

	it("posts the panel's page once the window is announced, and nothing for the announcement itself", async () => {
		const { wb, sent } = make();
		wb.handleFromPage(announce());
		await new Promise((r) => setTimeout(r, 10));
		expect(sent).toEqual([]);
		wb.panel(page);
		expect(sent).toEqual([panelMsg(page)]);
		await wb.dispose();
	});

	it("does not repost an unchanged value, but posts a change, and null for a closed panel", async () => {
		vi.useFakeTimers();
		try {
			const { wb, sent } = make();
			wb.handleFromPage(announce());
			wb.panel(page);
			wb.panel({ ...page });
			expect(sent).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1000);
			wb.panel({ title: "Other", url: "https://forms.example.org/other" });
			await vi.advanceTimersByTimeAsync(1000);
			wb.panel(null);
			expect(sent).toEqual([
				panelMsg(page),
				panelMsg({ title: "Other", url: "https://forms.example.org/other" }),
				panelMsg(null),
			]);
			await wb.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	describe("the throttle", () => {
		const titled = (title: string) => ({ title, url: "https://forms.example.org/apply" });
		const titleOf = (msg: string) => JSON.parse(msg).params.page.title;

		it("sends a title that changes fast at most once a second: the first at once, then the latest", async () => {
			vi.useFakeTimers();
			try {
				const { wb, sent } = make();
				wb.handleFromPage(announce());
				for (let i = 1; i <= 5; i++) wb.panel(titled(`T${i}`));
				expect(sent.map(titleOf)).toEqual(["T1"]);
				await vi.advanceTimersByTimeAsync(999);
				expect(sent).toHaveLength(1);
				await vi.advanceTimersByTimeAsync(1);
				expect(sent.map(titleOf)).toEqual(["T1", "T5"]);
				// and nothing more once the latest is sent
				await vi.advanceTimersByTimeAsync(5000);
				expect(sent).toHaveLength(2);
				await wb.dispose();
			} finally {
				vi.useRealTimers();
			}
		});

		it("sends a title rewritten every 100 ms: about one notice a second, and the last value at the end", async () => {
			vi.useFakeTimers();
			try {
				const { wb, sent } = make();
				wb.handleFromPage(announce());
				for (let i = 1; i <= 50; i++) {
					wb.panel(titled(`T${i}`));
					await vi.advanceTimersByTimeAsync(100);
				}
				await vi.advanceTimersByTimeAsync(2000);
				expect(sent.length).toBeLessThanOrEqual(7);
				expect(titleOf(sent[sent.length - 1])).toBe("T50");
				await wb.dispose();
			} finally {
				vi.useRealTimers();
			}
		});

		it("sends a closed panel (null) at once, and drops a pending title", async () => {
			vi.useFakeTimers();
			try {
				const { wb, sent } = make();
				wb.handleFromPage(announce());
				wb.panel(titled("T1"));
				wb.panel(titled("T2"));
				wb.panel(null);
				expect(sent).toEqual([panelMsg(titled("T1")), panelMsg(null)]);
				await vi.advanceTimersByTimeAsync(2000);
				expect(sent).toHaveLength(2);
				await wb.dispose();
			} finally {
				vi.useRealTimers();
			}
		});

		it("sends nothing after dispose, even with a title pending", async () => {
			vi.useFakeTimers();
			try {
				const { wb, sent } = make();
				wb.handleFromPage(announce());
				wb.panel(titled("T1"));
				wb.panel(titled("T2"));
				await wb.dispose();
				await vi.advanceTimersByTimeAsync(5000);
				expect(sent.map(titleOf)).toEqual(["T1"]);
			} finally {
				vi.useRealTimers();
			}
		});
	});

	it("posts the current value again after a new window announcement, even if unchanged", async () => {
		const { wb, sent } = make();
		wb.handleFromPage(announce("1".repeat(32)));
		wb.panel(page);
		expect(sent).toHaveLength(1);
		wb.handleFromPage(announce("2".repeat(32)));
		wb.panel(page);
		expect(sent).toEqual([panelMsg(page), panelMsg(page)]);
		await wb.dispose();
	});
});
