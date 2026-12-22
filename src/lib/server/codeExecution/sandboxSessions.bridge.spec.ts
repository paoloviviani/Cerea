import { describe, expect, it, vi } from "vitest";
import { SandboxError } from "#lib/server/sandbox/client.ts";
import { SandboxSessions, type SandboxApi } from "./sandboxSessions";
import { BRIDGE_EXEC_EXTRA_SECONDS, type BridgeHandler } from "./toolBridge";
import { createRunToolServer } from "#lib/server/runTools/server.ts";
import { codeRunGrant } from "#lib/server/runTools/grant.ts";

const serverFor = (handler: BridgeHandler) =>
	createRunToolServer({
		grant: codeRunGrant({ userId: "u1", conversationId: "c1" }),
		source: handler,
	});

const okReply = {
	ok: true,
	stdout: "done\n",
	stderr: "",
	result: null,
	error: null,
	files: [],
	timeout: null,
};
const exec = (stdout = "", exit_code = 0) => ({
	exit_code,
	stdout,
	stderr: "",
	truncated: false,
	timed_out: false,
});

/** A sandbox whose run executes `script`, which may post requests to the relay and read answers. */
function sandbox(
	script: (env: {
		run: string;
		post: (n: number, body: object) => void;
		answer: (n: number) => Promise<Record<string, unknown>>;
	}) => Promise<void>,
	rejectExtra = false
) {
	const files = new Map<string, string>();
	const runs: Array<{ timeoutSeconds?: number; stdin: Record<string, unknown> }> = [];
	let active = true;
	const waiters: Array<() => void> = [];
	const api = {
		lease: vi.fn(async () => ({ id: "l1", kind: "exec", owner: "o", state: "ready" })),
		status: vi.fn(async () => ({ id: "l1", kind: "exec", owner: "o", state: "ready" })),
		release: vi.fn(async () => undefined),
		getFile: vi.fn(async () => new Uint8Array()),
		putFile: vi.fn(async (_id: string, path: string, data: Uint8Array) => {
			files.set(path.replace(".bridge/", ""), Buffer.from(data).toString());
		}),
		exec: vi.fn(
			async (_id: string, req: { cmd?: string[]; stdin?: string; timeoutSeconds?: number }) => {
				const cmd = req.cmd ?? [];
				if (cmd[0] === "test") return exec();
				if (cmd[1] === "/opt/execd/run.py") {
					const stdin = JSON.parse(req.stdin ?? "{}") as { bridge?: { run: string } };
					runs.push({ timeoutSeconds: req.timeoutSeconds, stdin });
					if (rejectExtra && runs.length === 1)
						throw new SandboxError(400, "bad_timeout", "too long");
					const run = stdin.bridge?.run ?? "";
					await script({
						run,
						post: (n, body) => {
							files.set(`req-${run}-${n}.json`, JSON.stringify({ ...body, id: n }));
							waiters.splice(0).forEach((w) => w());
						},
						answer: async (n) => {
							for (let i = 0; i < 400; i++) {
								const raw = files.get(`res-${run}-${n}.json`);
								if (raw) return JSON.parse(raw);
								await new Promise((r) => setTimeout(r, 5));
							}
							throw new Error("no answer");
						},
					});
					return exec(JSON.stringify(okReply) + "\n");
				}
				if (cmd[2] === "wait") {
					const key = `req-${cmd[3]}-${cmd[4]}.json`;
					for (;;) {
						if (files.has(key)) return exec(`${files.get(key)}\n`);
						if (!active) return exec("", 4);
						await new Promise<void>((r) => {
							waiters.push(r);
							setTimeout(r, 30);
						});
					}
				}
				if (cmd[0] === "rm" && cmd.includes("/workspace/.bridge/active")) {
					active = false;
					waiters.splice(0).forEach((w) => w());
				}
				return exec();
			}
		),
	};
	return {
		api,
		files,
		runs,
		sessions: new SandboxSessions(api as unknown as SandboxApi),
		isActive: () => active,
	};
}

const request = (bridge?: ReturnType<typeof serverFor>) => ({
	conversationId: "c1",
	owner: "u1",
	code: "tools.call('a')",
	timeoutSeconds: 60,
	figuresSource: "",
	files: [],
	...(bridge ? { bridge } : {}),
});

describe("a run with the tools bridge (ADR 0141)", () => {
	it("serves the run's calls while its command runs, gives it the waiting time, and ends the relay after", async () => {
		const handler: BridgeHandler = {
			list: async () => [],
			call: vi.fn(async (name) => ({ ok: true as const, text: `result of ${name}` })),
		};
		let answered: Record<string, unknown> = {};
		const sb = sandbox(async ({ post, answer }) => {
			post(1, { jsonrpc: "2.0", method: "tools/call", params: { name: "a", arguments: {} } });
			answered = await answer(1);
		});
		const result = await sb.sessions.run(request(serverFor(handler)));
		expect(result.reply.ok).toBe(true);
		expect(answered).toEqual({
			jsonrpc: "2.0",
			id: 1,
			result: { content: [{ type: "text", text: "result of a" }] },
		});
		expect(sb.runs[0].timeoutSeconds).toBe(60 + 30 + BRIDGE_EXEC_EXTRA_SECONDS);
		// The chat made the run's id and told the daemon; the marker is gone once the run is over.
		expect(sb.runs[0].stdin.bridge).toEqual({ run: expect.stringMatching(/^[0-9a-f]{32}$/) });
		expect(sb.isActive()).toBe(false);
	});

	it("a run without a bridge is as before: no relay, no extra time, no run id", async () => {
		const sb = sandbox(async () => undefined);
		await sb.sessions.run(request());
		expect(sb.runs[0].timeoutSeconds).toBe(90);
		expect(sb.runs[0].stdin.bridge).toBeUndefined();
		expect(sb.files.has("active")).toBe(false);
	});

	it("tries again without the extra time when the manager's longest command is shorter", async () => {
		const handler: BridgeHandler = {
			list: async () => [],
			call: async () => ({ ok: true, text: "" }),
		};
		const sb = sandbox(async () => undefined, true);
		const result = await sb.sessions.run(request(serverFor(handler)));
		expect(result.reply.ok).toBe(true);
		expect(sb.runs.map((r) => r.timeoutSeconds)).toEqual([90 + BRIDGE_EXEC_EXTRA_SECONDS, 90]);
	});
});
