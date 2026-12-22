import { describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

const insertMany = vi.fn().mockResolvedValue({ insertedCount: 0 });
const db = vi.hoisted(() => ({ ready: true }));
vi.mock("#lib/server/database.ts", () => ({
	// Undefined until the connection is up, as in database.ts.
	get collections() {
		return db.ready
			? { nestedAgentCalls: { insertMany: (...args: unknown[]) => insertMany(...args) } }
			: undefined;
	},
}));

const { recordNestedAgentCalls, redactSecrets } = await import("./nestedAgentCallLog");

const ctx = { conversationId: new ObjectId(), messageId: "msg-1", generationId: "gen-1" };

const call = (id: string, name: string, args: string, repeatCount = 1) => ({
	id,
	name,
	arguments: args,
	repeatCount,
});
const ok = (id: string, text = "fine"): ChatCompletionMessageParam =>
	({ role: "tool", tool_call_id: id, content: text }) as ChatCompletionMessageParam;
const err = (id: string, text: string): ChatCompletionMessageParam =>
	({ role: "tool", tool_call_id: id, content: `Error: ${text}` }) as ChatCompletionMessageParam;

function rowsFrom(
	calls: Parameters<typeof recordNestedAgentCalls>[3],
	toolMessages: ChatCompletionMessageParam[] = [],
	refused: Parameters<typeof recordNestedAgentCalls>[5] = []
) {
	insertMany.mockClear();
	recordNestedAgentCalls(ctx, "sandbox", 3, calls, toolMessages, refused);
	return (insertMany.mock.calls[0]?.[0] ?? []) as Array<Record<string, unknown>>;
}

describe("nested agent call log", () => {
	it("never throws when the database has not connected yet", () => {
		db.ready = false;
		try {
			expect(() =>
				recordNestedAgentCalls(ctx, "sandbox", 0, [call("c1", "x", "{}")], [ok("c1")])
			).not.toThrow();
		} finally {
			db.ready = true;
		}
	});

	it("keeps the real command, not the lossy update parameters", () => {
		const args = '{"cmd":"exec","args":["exec","sbx-1","tail -5 /tmp/run2.log"]}';
		const rows = rowsFrom([call("c1", "hf_sandbox_exec", args)], [ok("c1")]);

		expect(rows[0].arguments).toContain("tail -5 /tmp/run2.log");
		expect(rows[0]).toMatchObject({ toolName: "hf_sandbox_exec", status: "success" });
	});

	it("records the repeat count that makes a polling loop visible", () => {
		const args = '{"cmd":"exec","args":["exec","sbx-1","tail /tmp/run2.log"]}';
		const rows = rowsFrom([call("c1", "hf_sandbox_exec", args, 7)], [ok("c1")]);

		expect(rows[0]).toMatchObject({ repeatCount: 7, status: "success" });
	});

	it("keeps the server's rejection text verbatim", () => {
		const rows = rowsFrom(
			[call("c1", "hf_sandbox_exec", "{}")],
			[err("c1", 'Input validation error: cmd: Invalid input: expected "exec"')]
		);

		expect(rows[0]).toMatchObject({ status: "error" });
		expect(rows[0].error).toContain('expected "exec"');
	});

	it("never writes a credential into the database", () => {
		const args = JSON.stringify({
			args: [
				"exec",
				"sbx-1",
				'export HF_TOKEN=hf_AbCdEfGhIjKlMnOpQrSt && curl -H "Authorization: Bearer sk-live-abcdefgh1234"',
			],
		});
		const rows = rowsFrom([call("c1", "hf_sandbox_exec", args)], [ok("c1")]);

		const serialized = JSON.stringify(rows);
		expect(serialized).not.toContain("hf_AbCdEfGhIjKlMnOpQrSt");
		expect(serialized).not.toContain("sk-live-abcdefgh1234");
		expect(serialized).toContain("<redacted>");
	});

	it("redacts a quoted secret whole, not just its first word", () => {
		// Reported in review: a value class that stops at whitespace leaves most of
		// `PASSWORD="correct horse battery staple"` in the database.
		const out = redactSecrets('PASSWORD="correct horse battery staple" --epochs 3');

		expect(out).not.toContain("horse");
		expect(out).not.toContain("staple");
		expect(out).toContain("--epochs 3");
	});

	it("redacts a credential passed as a CLI flag", () => {
		// The other reported gap: whitespace-separated flags matched nothing.
		expect(redactSecrets("train --password hunter2 --epochs 3")).not.toContain("hunter2");
		expect(redactSecrets("train --api-key=abcdefgh12345 --epochs 3")).not.toContain("abcdefgh");
		expect(redactSecrets("train --password hunter2 --epochs 3")).toContain("--epochs 3");
	});

	it("leaves an ordinary command alone", () => {
		const cmd = "python train.py --epochs 3 --lr 0.001 --batch-size 8";
		expect(redactSecrets(cmd)).toBe(cmd);
	});

	it("redacts assignments without swallowing the command around them", () => {
		const out = redactSecrets("python train.py --token=hf_SecretValue123 --epochs 3");

		expect(out).not.toContain("hf_SecretValue123");
		expect(out).toContain("python train.py");
		expect(out).toContain("--epochs 3");
	});

	it("truncates a long command and never stores output", () => {
		const rows = rowsFrom([call("c1", "hf_sandbox_exec", "x".repeat(5_000))], [ok("c1")]);

		expect((rows[0].arguments as string).length).toBeLessThan(700);
		expect(rows[0]).not.toHaveProperty("output");
	});

	it("counts a call the executor never answered", () => {
		const rows = rowsFrom([call("c1", "hf_sandbox_fs", "{}")], []);

		expect(rows[0]).toMatchObject({ status: "error", error: "no result observed for this call" });
	});

	it("records a refused call with its arguments and repeat count", () => {
		// A refusal never reaches the executor, so it carries its own metadata —
		// otherwise a refusal loop, the thing this log exists to surface, reads as
		// a series of unrelated first attempts.
		const rows = rowsFrom([], [], [call("c1", "hf_jobs", '{"operation":"uv"}', 3)]);

		expect(rows[0]).toMatchObject({ toolName: "hf_jobs", status: "error", repeatCount: 3 });
		expect(rows[0].arguments).toContain("uv");
		expect(rows[0].error).toContain("not available");
	});

	it("writes nothing when the iteration made no calls", () => {
		insertMany.mockClear();
		recordNestedAgentCalls(ctx, "sandbox", 0, [], [], []);
		expect(insertMany).not.toHaveBeenCalled();
	});

	it("never throws into the sub-agent loop when the insert fails", () => {
		insertMany.mockClear();
		insertMany.mockRejectedValueOnce(new Error("mongo down"));
		expect(() =>
			recordNestedAgentCalls(ctx, "sandbox", 1, [call("c1", "hf_sandbox_exec", "{}")], [ok("c1")])
		).not.toThrow();
	});
});

describe("a refused call's reason", () => {
	it("is kept, so a call over the limit does not read as not offered", () => {
		const rows = rowsFrom(
			[],
			[],
			[{ ...call("c1", "web_search", "{}"), reason: "Not run: the limit was reached." }]
		);
		expect(rows[0].error).toBe("Not run: the limit was reached.");
	});
});

describe("more kinds of secret", () => {
	it.each([
		["SECRET_KEY=abc123def", "abc123def"],
		["AWS_SECRET_KEY: abc123def", "abc123def"],
		["STRIPE_SECRET_KEY=abc123def", "abc123def"],
		["SECRET_KEY_BASE=abc123def", "abc123def"],
		["const c = { secretKey: abc123def };", "abc123def"],
		["passphrase: abc123def", "abc123def"],
		["DB_PASS=abc123def", "abc123def"],
		['{"SMTP_PASS": "abc123def"}', "abc123def"],
		["use sk_live_abc123def456", "abc123def456"],
		["use sk_test_abc123def456", "abc123def456"],
		["use rk_live_abc123def456", "abc123def456"],
		["Cookie: theme=dark; sid=abc123def", "abc123def"],
		["< Set-Cookie: sid=abc123def; HttpOnly", "abc123def"],
		['curl -H "Cookie: sid=abc123def" https://x.test', "abc123def"],
		['{"cookie": "sid=abc123def"}', "abc123def"],
		["-----BEGIN PRIVATE KEY-----\nabc123def\n-----END PRIVATE KEY-----", "abc123def"],
		[
			"private_key=-----BEGIN RSA PRIVATE KEY-----\nabc123def\n-----END RSA PRIVATE KEY-----",
			"abc123def",
		],
		["-----BEGIN OPENSSH PRIVATE KEY-----\nabc123def (cut", "abc123def"],
		["max_tokens: hunter2abc", "hunter2abc"],
		['{"tokenizer_secret": "abc123def"}', "abc123def"],
	])("redacts %j", (text, secret) => {
		expect(redactSecrets(text)).not.toContain(secret);
		expect(redactSecrets(text)).toContain("<redacted>");
	});

	it.each([
		"pass: 3 tests",
		"the bypass = x",
		"all_pass = True",
		"Cookie: a small file a site stores.",
		"-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
		"max_tokens=4096",
		"train(max_tokens=4096) --max-tokens 512",
		"prompt_tokens: 12, completion_tokens: 7",
		'{"max_tokens": "4096", "prompt_tokens": 12}',
		'{"tokenizer": "gpt2", "token_type": "bearer"}',
	])("leaves %j", (text) => {
		expect(redactSecrets(text)).toBe(text);
	});

	it("stays linear on about a megabyte of hostile input", () => {
		const units = [
			"-----BEGIN PRIVATE KEY-----\n",
			"-----BEGIN ",
			"a",
			"a_",
			"a-",
			"_PASS",
			"token",
			"tokens: 1 ",
			"cookie: ",
			"cookie:a=",
			"secret_key",
			"sk_live_",
		];
		for (const unit of units) {
			const text = unit.repeat(Math.ceil(1_000_000 / unit.length));
			const started = Date.now();
			redactSecrets(text);
			expect(Date.now() - started, unit).toBeLessThan(1_000);
		}
	}, 30_000);
});

describe("a count of tokens beside a secret", () => {
	it.each([
		"GET https://api.x/v1?api_key=S3cretValue99&max_tokens=100",
		'curl "https://api.x/v1?access_token=S3cretValue99&max_tokens=100"',
		JSON.stringify({ cmd: 'curl "https://api.x/v1?access_token=S3cretValue99&max_tokens=100"' }),
		'curl -d "client_secret=S3cretValue99&max_tokens=100" u',
		"PASSWORD=S3cretValue99|max_tokens=5",
		'LOGIN_PASSWORD="S3cretValue99 horse tokens 42"',
		"Cookie: sid=S3cretValue99; tokens=12",
		'{"Cookie": ["sid=S3cretValue99", "a=b"]}',
		"'set-cookie': ['sid=1', 'b=[x]; c=S3cretValue99']",
		'{"Set-Cookie": ["sid=S3cretValue99; Path=/',
		"'set-cookie': ['a=1', 'sid=S3cretValue99; Pa",
		'"set-cookie": [{"name": "sid", "value": "S3cretValue99"}]',
	])("does not keep the secret: %s", (text) => {
		expect(redactSecrets(text)).not.toContain("S3cretValue99");
	});

	it.each([
		"db_test_pass=482913",
		"authorization_tokens=1234567",
		"API_TOKENS=99887766",
		"access_tokens=1234567",
		'"secret_tokens": "1234567"',
	])("redacts a number that is itself the secret: %s", (text) => {
		expect(redactSecrets(text)).not.toMatch(/\d{6}/);
	});

	it.each([
		"max_tokens=100 temperature=0",
		"--max-tokens 4096",
		'{"prompt_tokens": 512, "max_tokens": "4096"}',
		"tests_pass=true all_tests_pass=3",
		"total_tokens=123456789 author_tokens=12",
		"const cookie: [string, number] = x",
	])("leaves a plain count alone: %s", (text) => {
		expect(redactSecrets(text)).toBe(text);
	});
});

describe("a PEM header with no END", () => {
	const BEGIN = "-----BEGIN PRIVATE KEY-----";
	const piece = "MIIEvQIBADANBgkqhkiG9w0BAQEFAAS";
	const narrow = Array<string>(20).fill(piece);
	const headers = "Proc-Type: 4,ENCRYPTED\\nDEK-Info: AES-128-CBC,0A1B\\n\\n";
	it.each([
		["one piece", `${BEGIN}\n${piece}`],
		["narrow lines", [BEGIN, ...narrow].join("\n")],
		["narrow lines in a JSON string", [BEGIN, ...narrow].join("\\n")],
		["escaped headers", `${BEGIN}\\n${headers}${piece}`],
		["double escapes", `${BEGIN}\\\\n${piece}`],
		["a space", `${BEGIN} ${piece}`],
		["nothing between", `${BEGIN}${piece}`],
		["a long comment", `${BEGIN}\nComment: ${"x ".repeat(600)}\n\n${piece}\n${piece}`],
		["a numbered piece", `1:${BEGIN}\n2:${piece}`],
		["entities", `${BEGIN}&#10;${piece}`],
		["array items", [BEGIN, ...narrow].map((l) => `"${l}"`).join(", ")],
		["joined strings", [BEGIN, ...narrow].map((l) => `"${l}"`).join(" +\n")],
	])("takes the rest of a cut key: %s", (_, text) => {
		expect(redactSecrets(`a ${text}`)).not.toContain("MIIEvQ");
	});
	const line = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7Vq0hB1k3xYzR";
	it.each([
		["grep -n", (l: string, i: number) => `${i + 1}:${l}`],
		["grep -r", (l: string) => `id_rsa:${l}`],
		["a diff", (l: string) => `-${l}`],
		["a quote", (l: string) => `> ${l}`],
		["a log", (l: string) => `app-1  | ${l}`],
		["an array", (l: string) => `"${l}",`],
	])("takes a cut key whose lines carry the prefix of %s", (_, prefix) => {
		const cut = [BEGIN, "X-Any: header", ...Array<string>(30).fill(line)].map(prefix).join("\n");
		expect(redactSecrets(cut)).not.toContain("MIIEvQ");
		// Followed by a whole key, and with its END far away.
		const whole = `${BEGIN}\n${line}\n-----END PRIVATE KEY-----\nafter`;
		expect(redactSecrets(`${cut}\n${whole}`)).not.toContain("MIIEvQ");
		expect(redactSecrets(`${cut}\n${whole}`)).toContain("after");
		const long = Array<string>(400).fill(line).map(prefix).join("\n");
		expect(redactSecrets(`${BEGIN}\n${long}\n-----END PRIVATE KEY-----`)).toBe("<redacted>");
	});
	it("keeps the code around a mention of the header", () => {
		const code = `if s.startswith("${BEGIN}"):\n    return parse(s)`;
		expect(redactSecrets(code)).toBe('if s.startswith("<redacted>"):\n    return parse(s)');
	});
	it("keeps prose about the header, paths and hashes included", () => {
		const rest = `.\nIt lives in src/lib/server/textGeneration/builtinTools/nested.ts since ${"0a1b2c3d".repeat(5)}.`;
		expect(redactSecrets(`Looks for "${BEGIN}"${rest}`)).toBe(`Looks for "<redacted>"${rest}`);
	});
	it("stays linear on many headers", () => {
		const start = performance.now();
		redactSecrets(BEGIN.repeat(36_000));
		redactSecrets(`${BEGIN}")${"aB".repeat(10)} `.repeat(18_000));
		redactSecrets('"cookie":['.repeat(100_000));
		expect(performance.now() - start).toBeLessThan(3_000);
	});
});
