/**
 * `scripts/handoff-eval.ts` run as it is run, against a local fake of an OpenAI-compatible server:
 * resume, retries, and that nothing published names the key or the endpoint.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CASES } from "./cases";

const KEY = "sk-fake-Zk39dPq0aLm2";
const SCRIPT = resolve("scripts/handoff-eval.ts");
const prompt = (id: string) => CASES.find((c) => c.id === id)?.prompt ?? "";

interface Seen {
	auth: string | undefined;
	model: string;
	messages: Array<{ role: string; content: string; reasoning_content?: string }>;
	tools: unknown[];
}
type Reply = (seen: Seen, res: ServerResponse) => void;

const send = (res: ServerResponse, status: number, body: unknown, headers = {}) => {
	res.writeHead(status, { "content-type": "application/json", ...headers });
	res.end(typeof body === "string" ? body : JSON.stringify(body));
};
const completion = (res: ServerResponse, message: Record<string, unknown>) =>
	send(res, 200, {
		choices: [{ message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
		usage: { prompt_tokens: 100, completion_tokens: 10 },
	});
const call = (name: string, args: unknown, id: string) => ({
	id,
	type: "function",
	function: { name, arguments: JSON.stringify(args) },
});
const answer: Reply = (_, res) => completion(res, { content: "An answer." });
const handOff: Reply = (_, res) =>
	completion(res, {
		content: "",
		tool_calls: [
			call("delegate", { task: "x".repeat(900) }, "a"),
			call("delegate", { task: "y" }, "b"),
		],
	});

let reply: Reply = answer;
let seen: Seen[] = [];
let base = "";
let dir = "";
const server = createServer((req: IncomingMessage, res) => {
	let body = "";
	req.on("data", (chunk) => (body += chunk));
	req.on("end", () => {
		const request = { ...JSON.parse(body), auth: req.headers.authorization } as Seen;
		seen.push(request);
		reply(request, res);
	});
});

beforeAll(async () => {
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => {
	server.closeAllConnections();
	server.close();
});
beforeEach(() => {
	seen = [];
	reply = answer;
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = mkdtempSync(join(tmpdir(), "handoff-"));
});

function start(env: Record<string, string> = {}, args: string[] = []) {
	const child = spawn(process.execPath, [SCRIPT, ...args], {
		env: {
			PATH: process.env.PATH,
			OPENAI_BASE_URL: base,
			OPENAI_API_KEY: KEY,
			MODEL: "fake/model",
			OUT: dir,
			REPEAT: "1",
			RETRY_BASE_MS: "1",
			...env,
		},
	});
	let output = "";
	child.stdout.on("data", (d) => (output += d));
	child.stderr.on("data", (d) => (output += d));
	const exited = new Promise<{ code: number | null; output: string }>((done) =>
		child.on("close", (code) => done({ code, output }))
	);
	return { child, exited };
}
const run = (env?: Record<string, string>, args?: string[]) => start(env, args).exited;
const lines = () => readFileSync(join(dir, "today-fake_model.jsonl"), "utf8").split("\n");
const records = () =>
	lines().flatMap((l) => {
		try {
			return [JSON.parse(l)];
		} catch {
			return [];
		}
	});
const published = () => lines().join("\n") + readFileSync(join(dir, "today-fake_model.md"), "utf8");

describe("scripts/handoff-eval.ts", () => {
	it("records a hand-off round whole, sends the snapshot and summarises", async () => {
		reply = (request, res) => handOff(request, res);
		const { code, output } = await run({ CASE: "vendors-sso,febbraio-2028", REPEAT: "2" });
		expect(code, output).toBe(0);
		expect(seen).toHaveLength(4);
		expect(seen[0]?.auth).toBe(`Bearer ${KEY}`);
		expect(seen[0]?.tools.length).toBeGreaterThan(15);
		expect(seen[0]?.messages[0]?.role).toBe("system");
		const record = records().find((r) => r.case === "vendors-sso");
		expect(record).toMatchObject({ end: "hand-off", promptTokens: 100, completionTokens: 10 });
		expect(record.rounds[0].calls.map((c: { name: string }) => c.name)).toEqual([
			"delegate",
			"delegate",
		]);
		expect(record.rounds[0].calls[0].args).toHaveLength(300);
		const md = published();
		expect(md).toContain("Hand-off cases, handed off: 2/2 (100%)");
		expect(md).toContain("Stay cases, kept in the chat: 0/2 (0%)");
	});

	it("says how many runs are missing and which cases have none, and nothing when complete", async () => {
		await run({ CASE: "febbraio-2028", REPEAT: "2" });
		await run({ CASE: "python-none" });
		const md = published();
		const total = CASES.length * 2;
		expect(md.split("\n").slice(0, 6).join("\n")).toContain(
			`${total - 3} of ${total} runs (${CASES.length} cases x 2) are missing. Cases with none: `
		);
		const none = /Cases with none: (.*)\./.exec(md)?.[1]?.split(", ") ?? [];
		expect(none).toHaveLength(CASES.length - 2);
		expect(none).not.toContain("python-none");

		const whole = records()[0];
		const all = CASES.map((c) => ({ ...whole, case: c.id, repeat: 1 }));
		// The hash is per case, so one run of each gives the script's own.
		await run();
		const hashes = new Map(records().map((r) => [r.case, r.hash]));
		writeFileSync(
			join(dir, "today-fake_model.jsonl"),
			all.map((r) => JSON.stringify({ ...r, hash: hashes.get(r.case) })).join("\n") + "\n"
		);
		await run({}, ["--summary"]);
		expect(published()).toContain(`${CASES.length} runs judged`);
		expect(published()).not.toContain("are missing");
	});

	it("counts a follow-up as a hand-off and marks it, from the arguments before they are cut", async () => {
		const handed = (args: unknown) => (_: Seen, res: ServerResponse) =>
			completion(res, { tool_calls: [call("hand_off", args, "a")] });
		const env = { VARIANT: "sub-chats", CASE: "vendors-sso" };
		const file = join(dir, "sub-chats-fake_model.jsonl");
		const read = () => JSON.parse(readFileSync(file, "utf8").trim());
		const md = () => readFileSync(join(dir, "sub-chats-fake_model.md"), "utf8");
		const count = (n: number) => `had none (counted as hand-offs): ${n}`;

		reply = handed({ task: "x".repeat(900), title: "t", sub_chat: "s1" });
		await run(env);
		const record = read();
		expect(record.end).toBe("hand-off");
		expect(record.rounds[0].calls[0]).toMatchObject({ followUp: true });
		expect(record.rounds[0].calls[0].args).not.toContain("sub_chat");
		expect(md()).toContain("Hand-off cases, handed off: 1/1 (100%)");
		expect(md()).toContain(count(1));

		// As an older script wrote it: no mark, and only the start of the arguments.
		const old = async (args: string) => {
			record.rounds[0].calls = [{ name: "hand_off", args }];
			writeFileSync(file, `${JSON.stringify(record)}\n`);
			await run(env, ["--summary"]);
			return md();
		};
		expect(await old('{"sub_chat":"s1","task":"xxx')).toContain(count(1));
		expect(await old('{"task":"say \\"sub_chat\\": \\"s1\\"","title":"t"}')).toContain(count(0));
		expect(await old('{"task":"xxx')).toContain(count(0));

		rmSync(file);
		reply = handed({ task: "y", title: "t" });
		await run(env);
		expect(read().rounds[0].calls[0].followUp).toBe(false);
		expect(md()).toContain(count(0));
	});

	it("runs the simulated tools round by round, echoing reasoning, up to eight rounds", async () => {
		reply = (_, res) =>
			completion(res, {
				content: "",
				reasoning_content: "thinking",
				tool_calls: [call("web_search", { query: "Norvane pricing" }, `c${seen.length}`)],
			});
		const { code } = await run({ CASE: "vendors-sso" });
		expect(code).toBe(0);
		expect(seen).toHaveLength(8);
		const last = seen[7]?.messages ?? [];
		expect(last.filter((m) => m.role === "tool")).toHaveLength(7);
		expect(last.at(-1)?.content).toContain("Norvane pricing and plans");
		expect(last.at(-2)?.reasoning_content).toBe("thinking");
		expect(records()[0]).toMatchObject({ end: "limit", promptTokens: 800 });
		expect(published()).toContain("Hand-off cases, handed off: 0/1 (0%)");
		expect(published()).toContain(
			"8-round limit without handing off: 1 (hand-off cases 1, counted as misses; stay cases 0, not in the hit rates)"
		);

		await run({ CASE: "febbraio-2028" });
		expect(published()).toContain("Stay cases, kept in the chat: no runs");
		expect(published()).toContain(
			"8-round limit without handing off: 2 (hand-off cases 1, counted as misses; stay cases 1, not in the hit rates)"
		);
		// Nothing held out was run: one set, so nothing is labelled as a mix.
		expect(published()).not.toContain("Held-out");
		expect(published()).not.toContain("all cases");
	});

	it("shows earlier and held-out cases side by side, each with its unscored runs", async () => {
		const search: Reply = (_, res) =>
			completion(res, { tool_calls: [call("web_search", { query: "q" }, `c${seen.length}`)] });
		const cut: Reply = (_, res) =>
			send(res, 200, { choices: [{ message: { content: "Well" }, finish_reason: "length" }] });
		// Earlier: a hand-off case out of rounds (a miss) and a stay case cut off.
		reply = search;
		await run({ CASE: "vendors-sso" });
		reply = cut;
		await run({ CASE: "febbraio-2028" });
		// Held out: a stay case out of rounds, a hand-off case cut off, and a stay case that stays.
		reply = search;
		await run({ CASE: "piscina-roccalta" });
		reply = cut;
		await run({ CASE: "musei-lunedi" });
		reply = (_, res) => send(res, 500, "busy");
		await run({ CASE: "cello-seat" });
		reply = answer;
		await run({ CASE: "observatory-evening" });

		const md = published();
		expect(md).toContain("| | Earlier cases | Held-out cases |");
		expect(md).toContain("| Hand-off cases, handed off | 0/1 (0%) | no runs |");
		expect(md).toContain("| Stay cases, kept in the chat | no runs | 1/1 (100%) |");
		expect(md).toContain("| Unscored runs (cut off, out of rounds or errored) | 1 | 3 |");
		expect(md).toContain("Hand-off cases, handed off (all cases): 0/1 (0%)");
		expect(md).toContain("Stay cases, kept in the chat (all cases): 1/1 (100%)");
		expect(md).toContain("## By kind (all cases)");
	});

	it("scores no reply cut off by the token limit, recorded now or as an answer before", async () => {
		reply = (_, res) =>
			send(res, 200, { choices: [{ message: { content: "Well" }, finish_reason: "length" }] });
		const ids = "vendors-sso,febbraio-2028";
		const first = await run({ CASE: ids });
		expect(first.code, first.output).toBe(0);
		expect(records().map((r) => r.end)).toEqual(["truncated", "truncated"]);
		const expected = [
			"0 runs judged",
			"Hand-off cases, handed off: no runs",
			"Stay cases, kept in the chat: no runs",
			"token limit, not in the hit rates: 2 (hand-off cases 1, stay cases 1)",
		];
		for (const text of expected) expect(published()).toContain(text);

		// As an older script wrote it.
		const old = records().map((r) => JSON.stringify({ ...r, end: "answer" }));
		writeFileSync(join(dir, "today-fake_model.jsonl"), old.join("\n") + "\n");
		await run({}, ["--summary"]);
		for (const text of expected) expect(published()).toContain(text);
	});

	it("summarises everything recorded, whatever this start selected", async () => {
		await run({ CASE: "febbraio-2028,python-none", REPEAT: "2" });
		await run({ CASE: "febbraio-2028" });
		expect(published()).toContain("4 runs judged");
		expect(published()).toContain("| python-none |");
	});

	it("takes held-out as the name of the held-out cases, and summarises them apart", async () => {
		const held = CASES.filter((c) => c.heldOut);
		await run({ CASE: "febbraio-2028" });
		expect(published()).not.toContain("Held-out cases");

		seen = [];
		const { code, output } = await run({ CASE: "held-out" });
		expect(code, output).toBe(0);
		expect(seen.map((s) => s.messages.at(-1)?.content).sort()).toEqual(
			held.map((c) => c.prompt).sort()
		);
		// Every run answered in words: a miss where a hand-off was due, a hit where not.
		const handOffs = held.filter((c) => c.expect === "hand-off").length;
		const stays = held.length - handOffs;
		expect(published()).toContain(`| Hand-off cases, handed off | no runs | 0/${handOffs} (0%) |`);
		expect(published()).toContain(
			`| Stay cases, kept in the chat | 1/1 (100%) | ${stays}/${stays} (100%) |`
		);
		// The rates below it count every case, and say so.
		expect(published()).toContain(
			`Stay cases, kept in the chat (all cases): ${stays + 1}/${stays + 1}`
		);
	});

	it("ends a run at a question to the user", async () => {
		reply = (_, res) =>
			completion(res, { tool_calls: [call("ask_user_question", { questions: [] }, "q")] });
		await run({ CASE: "usual-room" });
		expect(seen).toHaveLength(1);
		expect(records()[0].end).toBe("asked");
	});

	it("skips what is recorded, ignores a torn line, and redoes a changed case", async () => {
		await run({ CASE: "febbraio-2028,python-none" });
		expect(seen).toHaveLength(2);
		const file = join(dir, "today-fake_model.jsonl");
		appendFileSync(file, '{"case":"boiling-altitude","rou');
		seen = [];
		const second = await run({ CASE: "febbraio-2028,python-none,boiling-altitude" });
		expect(second.output).toContain("1 of 3 runs to do");
		expect(seen).toHaveLength(1);
		expect(records().map((r) => r.case)).toContain("boiling-altitude");

		const stale = records().map((r) =>
			r.case === "python-none" ? { ...r, hash: "0".repeat(16) } : r
		);
		writeFileSync(file, stale.map((r) => JSON.stringify(r)).join("\n") + "\n");
		seen = [];
		await run({ CASE: "febbraio-2028,python-none,boiling-altitude" });
		expect(seen.map((s) => s.messages.at(-1)?.content)).toEqual([prompt("python-none")]);
	});

	it("keeps finished runs through a kill", async () => {
		const ids = "febbraio-2028,python-none";
		let hung: () => void;
		const hanging = new Promise<void>((done) => (hung = done));
		reply = (request, res) =>
			request.messages.at(-1)?.content === prompt("python-none") ? hung() : answer(request, res);
		const first = start({ CASE: ids, CONCURRENCY: "1" });
		await hanging;
		first.child.kill("SIGKILL");
		await first.exited;
		expect(records().map((r) => r.case)).toEqual(["febbraio-2028"]);
		reply = answer;
		seen = [];
		const second = await run({ CASE: ids });
		expect(second.output).toContain("1 of 2 runs to do");
		expect(records()).toHaveLength(2);
	});

	it("retries 429 and 5xx, and honours Retry-After", async () => {
		const at: number[] = [];
		reply = (request, res) => {
			at.push(Date.now());
			if (at.length === 1) return send(res, 429, "slow down", { "retry-after": "1" });
			if (at.length === 2) return send(res, 503, "busy");
			answer(request, res);
		};
		const { code } = await run({ CASE: "febbraio-2028" });
		expect(code).toBe(0);
		expect(at).toHaveLength(3);
		expect((at[1] ?? 0) - (at[0] ?? 0)).toBeGreaterThanOrEqual(900);
		expect(records()[0].end).toBe("answer");
	});

	it("records an error without the key or the endpoint, and tries it again next time", async () => {
		const { port } = server.address() as AddressInfo;
		reply = (_, res) =>
			send(
				res,
				500,
				`upstream ${base}/x at 127.0.0.1:${port} and 10.1.2.3:8000 (gpu-1.internal.lan) rejected Bearer ${KEY} ${KEY}`
			);
		const first = await run({ CASE: "febbraio-2028" });
		expect(first.code).toBe(1);
		expect(seen).toHaveLength(3);
		const text = published() + first.output;
		expect(records()[0]).toMatchObject({ end: "error" });
		expect(records()[0].error).toContain("HTTP 500");
		expect(published()).toContain("1 errored");
		expect(published()).toContain("Stay cases, kept in the chat: no runs");
		for (const secret of [KEY, "127.0.0.1", String(port), "10.1.2.3", "internal.lan"]) {
			expect(text).not.toContain(secret);
		}
		reply = answer;
		const second = await run({ CASE: "febbraio-2028" });
		expect(second.code).toBe(0);
		expect(published()).toContain("1 runs judged, 0 errored");
	});

	it("keeps the key and the endpoint out of what the model wrote", async () => {
		reply = (_, res) => completion(res, { content: `I am at ${base} with ${KEY}` });
		await run({ CASE: "febbraio-2028" });
		expect(records()[0].answer).toBe("I am at [redacted] with [redacted]");
	});

	it("does not keep the address of an endpoint it cannot reach, and stops on a refused key", async () => {
		const gone = await run({ CASE: "febbraio-2028", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" });
		expect(records()[0].error).toMatch(/^network error/);
		expect(published() + gone.output).not.toContain("127.0.0.1");

		rmSync(join(dir, "today-fake_model.jsonl"));
		seen = [];
		reply = (_, res) => send(res, 401, { error: "bad key" });
		const refused = await run({ CONCURRENCY: "1" });
		expect(refused.code).toBe(1);
		expect(seen).toHaveLength(1);
	});

	it("reads the key from a file", async () => {
		const file = join(dir, "key");
		writeFileSync(file, `${KEY}\n`);
		await run({ CASE: "febbraio-2028", OPENAI_API_KEY: "", OPENAI_API_KEY_FILE: file });
		expect(seen[0]?.auth).toBe(`Bearer ${KEY}`);
	});

	it("counts a dry run and sends nothing", async () => {
		const { code, output } = await run({ REPEAT: "5" }, ["--dry-run"]);
		expect(code).toBe(0);
		expect(output).toContain("40 cases x 5 = 200 runs");
		expect(output).toContain("at most 1600 requests");
		expect(seen).toHaveLength(0);
	});
});
