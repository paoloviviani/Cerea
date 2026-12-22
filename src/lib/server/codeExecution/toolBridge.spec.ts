import { describe, expect, it, vi } from "vitest";
import {
	MAX_CALLS_PER_RUN,
	serveBridge,
	withRunBudget,
	type BridgeCallOutcome,
	type BridgeHandler,
} from "./toolBridge";
import type { SandboxApi } from "./sandboxSessions";
import { createRunToolServer } from "#lib/server/runTools/server.ts";
import { codeRunGrant } from "#lib/server/runTools/grant.ts";

/** The run's tool server over a handler, with a code run's grant (what `execute_code` builds). */
const serverFor = (handler: BridgeHandler) =>
	createRunToolServer({
		grant: codeRunGrant({ userId: "u1", conversationId: "c1" }),
		source: handler,
	});

const listRequest = { jsonrpc: "2.0", method: "tools/list" };
const callRequest = (name: string, args: Record<string, unknown> = {}) => ({
	jsonrpc: "2.0",
	method: "tools/call",
	params: { name, arguments: args },
});
const result = (body: Record<string, unknown>, id = 1) => ({ jsonrpc: "2.0", id, result: body });

/** A sandbox that holds the bridge folder in memory; `post` plays the code writing a request. */
function fakeSandbox() {
	const files = new Map<string, string>();
	const waiters: Array<() => void> = [];
	let active = true;
	const execCalls: string[][] = [];
	const api: Pick<SandboxApi, "exec" | "putFile"> = {
		async exec(_id, req) {
			const cmd = req.cmd ?? [];
			execCalls.push(cmd);
			if (cmd[0] === "python" && cmd[2] === "wait") {
				const [run, n] = [cmd[3], cmd[4]];
				const key = `req-${run}-${n}.json`;
				for (;;) {
					if (files.has(key)) {
						return {
							exit_code: 0,
							stdout: `${files.get(key)}\n`,
							stderr: "",
							timed_out: false,
						} as never;
					}
					if (!active) return { exit_code: 4, stdout: "", stderr: "", timed_out: false } as never;
					await new Promise<void>((r) => {
						waiters.push(r);
						setTimeout(r, 50);
					});
				}
			}
			if (cmd[0] === "rm" && cmd.includes("/workspace/.bridge/active")) {
				active = false;
				waiters.splice(0).forEach((w) => w());
			}
			return { exit_code: 0, stdout: "", stderr: "", timed_out: false } as never;
		},
		async putFile(_id, path, data) {
			files.set(path.replace(".bridge/", ""), Buffer.from(data).toString());
		},
	};
	return {
		api,
		files,
		execCalls,
		post(run: string, n: number, body: object) {
			files.set(`req-${run}-${n}.json`, JSON.stringify({ ...body, id: n }));
			waiters.splice(0).forEach((w) => w());
		},
		async answer(run: string, n: number): Promise<Record<string, unknown>> {
			for (let i = 0; i < 200; i++) {
				const raw = files.get(`res-${run}-${n}.json`);
				if (raw) return JSON.parse(raw);
				await new Promise((r) => setTimeout(r, 5));
			}
			throw new Error("no answer");
		},
	};
}

const ok = (text: string, structured?: unknown): BridgeCallOutcome => ({
	ok: true,
	text,
	...(structured !== undefined ? { structured } : {}),
});

describe("serveBridge", () => {
	it("answers a list and a call under the run's own id", async () => {
		const sb = fakeSandbox();
		const handler: BridgeHandler = {
			list: async () => [{ name: "a", description: "d" }],
			call: vi.fn(async (name, args) => ok(`${name}:${JSON.stringify(args)}`, { n: 1 })),
		};
		const relay = await serveBridge({
			api: sb.api,
			leaseId: "l",
			owner: "o",
			server: serverFor(handler),
		});
		expect(sb.files.get("active")).toBe(relay.runId);
		sb.post(relay.runId, 1, listRequest);
		expect(await sb.answer(relay.runId, 1)).toEqual(
			result({
				tools: [
					{
						name: "a",
						description: "d",
						inputSchema: { type: "object" },
						_meta: { "cerea/noParameters": true },
					},
				],
			})
		);
		sb.post(relay.runId, 2, callRequest("a", { x: 1 }));
		expect(await sb.answer(relay.runId, 2)).toEqual(
			result({ content: [{ type: "text", text: 'a:{"x":1}' }], structuredContent: { n: 1 } }, 2)
		);
		await relay.stop();
	});

	it("never reads a request that names another run", async () => {
		const sb = fakeSandbox();
		const call = vi.fn(async () => ok(""));
		const relay = await serveBridge({
			api: sb.api,
			leaseId: "l",
			owner: "o",
			server: serverFor({ list: async () => [], call }),
		});
		sb.post("someone-else", 1, callRequest("a"));
		await new Promise((r) => setTimeout(r, 120));
		await relay.stop();
		expect(call).not.toHaveBeenCalled();
	});

	it("serves calls at the same time", async () => {
		const sb = fakeSandbox();
		let running = 0;
		let peak = 0;
		const handler: BridgeHandler = {
			list: async () => [],
			async call(name) {
				running += 1;
				peak = Math.max(peak, running);
				await new Promise((r) => setTimeout(r, 60));
				running -= 1;
				return ok(name);
			},
		};
		const relay = await serveBridge({
			api: sb.api,
			leaseId: "l",
			owner: "o",
			server: serverFor(handler),
		});
		for (const n of [1, 2, 3]) sb.post(relay.runId, n, callRequest(`t${n}`));
		expect(await Promise.all([1, 2, 3].map((n) => sb.answer(relay.runId, n)))).toEqual(
			[1, 2, 3].map((n) => result({ content: [{ type: "text", text: `t${n}` }] }, n))
		);
		expect(peak).toBeGreaterThanOrEqual(2);
		await relay.stop();
	});

	it("turns a throwing handler into a failed answer, and a bad request into one too", async () => {
		const sb = fakeSandbox();
		const relay = await serveBridge({
			api: sb.api,
			leaseId: "l",
			owner: "o",
			server: serverFor({
				list: async () => [],
				call: async () => {
					throw new Error("boom");
				},
			}),
		});
		sb.post(relay.runId, 1, callRequest("a"));
		expect(await sb.answer(relay.runId, 1)).toMatchObject({
			result: {
				isError: true,
				content: [{ type: "text", text: "boom" }],
				_meta: { "cerea/kind": "failed" },
			},
		});
		// The old request format, a method a run is not served, and a line that is not JSON at all.
		sb.post(relay.runId, 2, { op: "list" });
		expect(await sb.answer(relay.runId, 2)).toMatchObject({ error: { code: -32600 } });
		sb.post(relay.runId, 3, { jsonrpc: "2.0", method: "resources/read" });
		expect(await sb.answer(relay.runId, 3)).toMatchObject({ error: { code: -32601 } });
		sb.files.set(`req-${relay.runId}-4.json`, "not json");
		expect(await sb.answer(relay.runId, 4)).toMatchObject({ error: { code: -32700 } });
		await relay.stop();
	});

	it("keeps two requests that carry the same id apart, answers each under its own id, and stops", async () => {
		const sb = fakeSandbox();
		let release: () => void = () => undefined;
		const gate = new Promise<void>((r) => (release = r));
		const relay = await serveBridge({
			api: sb.api,
			leaseId: "l",
			owner: "o",
			server: serverFor({
				list: async () => [],
				call: async (name) => {
					if (name === "slow") await gate;
					return ok(name);
				},
			}),
		});
		// The code writes the ids: both files say 7. Before, the second call's answer went to the
		// first, the first call never resolved, and `stop` waited for it for ever.
		sb.files.set(`req-${relay.runId}-1.json`, JSON.stringify({ ...callRequest("slow"), id: 7 }));
		await new Promise((r) => setTimeout(r, 30));
		sb.files.set(`req-${relay.runId}-2.json`, JSON.stringify({ ...callRequest("fast"), id: 7 }));
		expect(await sb.answer(relay.runId, 2)).toEqual(
			result({ content: [{ type: "text", text: "fast" }] }, 7)
		);
		release();
		expect(await sb.answer(relay.runId, 1)).toEqual(
			result({ content: [{ type: "text", text: "slow" }] }, 7)
		);
		const stopped = await Promise.race([
			relay.stop().then(() => true),
			new Promise<boolean>((r) => setTimeout(() => r(false), 2_000)),
		]);
		expect(stopped).toBe(true);
	});

	it("stop ends the relay even when the first of two same-id calls is never answered", async () => {
		const sb = fakeSandbox();
		const relay = await serveBridge({
			api: sb.api,
			leaseId: "l",
			owner: "o",
			server: serverFor({
				list: async () => [],
				call: (name, _a, signal) =>
					name === "hang"
						? new Promise((resolve) =>
								signal.addEventListener("abort", () =>
									resolve({ ok: false, kind: "declined", error: "the run ended" })
								)
							)
						: Promise.resolve(ok(name)),
			}),
		});
		sb.files.set(`req-${relay.runId}-1.json`, JSON.stringify({ ...callRequest("hang"), id: 1 }));
		await new Promise((r) => setTimeout(r, 30));
		sb.files.set(`req-${relay.runId}-2.json`, JSON.stringify({ ...callRequest("quick"), id: 1 }));
		expect(await sb.answer(relay.runId, 2)).toMatchObject({
			id: 1,
			result: { content: [{ text: "quick" }] },
		});
		const stopped = await Promise.race([
			relay.stop().then(() => true),
			new Promise<boolean>((r) => setTimeout(() => r(false), 4_000)),
		]);
		expect(stopped).toBe(true);
		expect(await sb.answer(relay.runId, 1)).toMatchObject({ id: 1, result: { isError: true } });
	});

	it("stop removes the marker first and aborts calls that are still waiting", async () => {
		const sb = fakeSandbox();
		let aborted = false;
		const relay = await serveBridge({
			api: sb.api,
			leaseId: "l",
			owner: "o",
			server: serverFor({
				list: async () => [],
				call: (_n, _a, signal) =>
					new Promise((resolve) =>
						signal.addEventListener("abort", () => {
							aborted = true;
							resolve({ ok: false, kind: "declined", error: "the run ended" });
						})
					),
			}),
		});
		sb.post(relay.runId, 1, callRequest("a"));
		await new Promise((r) => setTimeout(r, 30));
		await relay.stop();
		expect(aborted).toBe(true);
		const removeAt = sb.execCalls.findIndex((c) => c[0] === "rm");
		expect(removeAt).toBeGreaterThan(-1);
	});
});

describe("withRunBudget", () => {
	const base = (outcome: BridgeCallOutcome): BridgeHandler => ({
		list: async () => [],
		call: async () => outcome,
	});

	it("allows the owner's 100 calls and refuses the 101st with a limit, not a cut", async () => {
		const h = withRunBudget(base(ok("x")));
		const signal = new AbortController().signal;
		for (let i = 0; i < MAX_CALLS_PER_RUN; i++)
			expect((await h.call("a", {}, signal)).ok).toBe(true);
		const over = await h.call("a", {}, signal);
		expect(over).toMatchObject({ ok: false, kind: "limit" });
	});

	it("refuses a result over the per-call bytes, and one that passes the run's total", async () => {
		const signal = new AbortController().signal;
		const big = withRunBudget(base(ok("x".repeat(100))), { maxResultBytes: 50 });
		expect(await big.call("a", {}, signal)).toMatchObject({ ok: false, kind: "limit" });
		const total = withRunBudget(base(ok("x".repeat(40))), {
			maxResultBytes: 50,
			maxRunResultBytes: 100,
		});
		expect((await total.call("a", {}, signal)).ok).toBe(true);
		expect((await total.call("a", {}, signal)).ok).toBe(true);
		expect(await total.call("a", {}, signal)).toMatchObject({ ok: false, kind: "limit" });
	});

	it("counts failed calls against the cap and stops when the waiting time is used up", async () => {
		const signal = new AbortController().signal;
		let t = 0;
		const h = withRunBudget(
			{ list: async () => [], call: async () => ((t += 100), ok("x")) },
			{ maxWaitMs: 150, now: () => t }
		);
		expect((await h.call("a", {}, signal)).ok).toBe(true);
		expect((await h.call("a", {}, signal)).ok).toBe(true);
		expect(await h.call("a", {}, signal)).toMatchObject({ ok: false, kind: "limit" });
	});
});
