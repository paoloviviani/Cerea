import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { APPROVAL_REFUSAL_PREFIX } from "#lib/server/approval/decide.ts";
import { unattendedRefusalText } from "#lib/server/textGeneration/builtinTools/unattendedRefusal.ts";
import { untrustedPictureIntro } from "#lib/server/textGeneration/untrusted.ts";
import { makeTruncator } from "#lib/server/textGeneration/builtinTools/nestedAgent.ts";
import { buildEntries, capEntries, cleanText } from "./entries";
import { MOVED_NOTE } from "./notes";

const calls = (...list: Array<[string, string, object?]>): ChatCompletionMessageParam => ({
	role: "assistant",
	content: null,
	tool_calls: list.map(([id, name, args]) => ({
		id,
		type: "function" as const,
		function: { name, arguments: JSON.stringify(args ?? {}) },
	})),
});
const result = (id: string, content: string): ChatCompletionMessageParam => ({
	role: "tool",
	tool_call_id: id,
	content,
});

describe("buildEntries", () => {
	it("marks only the calls to Cerea's own tools", () => {
		const entries = buildEntries(
			[calls(["a", "remember"], ["b", "web_search"])],
			new Set(["web_search"])
		);
		expect(entries[0]).not.toHaveProperty("builtin");
		expect(entries[1]).toMatchObject({ builtin: true });
	});

	it("keeps what it was asked, what it wrote and each call with its result, in order", () => {
		const entries = buildEntries([
			{ role: "user", content: "Find the colour of the sky." },
			{
				role: "assistant",
				content: "I will search.",
				tool_calls: [
					{
						id: "a",
						type: "function",
						function: { name: "web_search", arguments: '{"query":"sky"}' },
					},
				],
			},
			result("a", "Blue."),
			{ role: "assistant", content: "It is blue." },
		]);
		expect(entries).toEqual([
			{ kind: "asked", text: "Find the colour of the sky." },
			{ kind: "wrote", text: "I will search." },
			{
				kind: "call",
				id: "a",
				tool: "web_search",
				label: "search “sky”",
				args: '{\n  "query": "sky"\n}',
				outcome: "ok",
				result: "Blue.",
			},
			{ kind: "wrote", text: "It is blue." },
		]);
	});

	it("tells ok, failed, refused and pending apart", () => {
		const entries = buildEntries([
			calls(
				["a", "srv_do"],
				["b", "srv_do"],
				["c", "srv_do"],
				["d", "nope"],
				["e", "srv_do"],
				["f", "srv_do"],
				["g", "srv_do"]
			),
			result("a", "fine"),
			result("b", "Error: it broke"),
			result("c", `Error: ${APPROVAL_REFUSAL_PREFIX} (srv:do), and a sub-agent cannot ask for it.`),
			result("d", "Tool 'nope' not available for delegate."),
			result("e", "Error: The person declined to run srv:do. Do not retry it."),
			result("f", `Error: ${unattendedRefusalText("srv:do")}`),
		]);
		const seen = entries.map((e) => (e.kind === "call" ? [e.id, e.outcome] : e.kind));
		expect(seen).toEqual([
			["a", "ok"],
			["b", "error"],
			["c", "refused"],
			["d", "refused"],
			["e", "refused"],
			["f", "refused"],
			["g", "pending"],
		]);
		// The reason is kept without the "Error: " the loop put on it.
		expect(entries[1]).toMatchObject({ result: "it broke" });
	});

	it("answers the latest call when a provider reuses an id", () => {
		const entries = buildEntries([
			calls(["call_0", "srv_do"]),
			result("call_0", "first"),
			calls(["call_0", "srv_do"]),
			result("call_0", "second"),
		]);
		expect(entries.map((e) => (e.kind === "call" ? e.result : ""))).toEqual(["first", "second"]);
	});

	it("marks the loop's own steering as notes, not as something a user asked", () => {
		const entries = buildEntries([
			{ role: "user", content: "brief" },
			{ role: "user", content: "[SYSTEM: You have used all your steps.]" },
			{ role: "user", content: MOVED_NOTE },
			{
				role: "user",
				content: [{ type: "text", text: untrustedPictureIntro("view_image") }],
			},
		]);
		expect(entries.map((e) => e.kind)).toEqual(["asked", "note", "note", "note"]);
		expect(entries[1]).toEqual({ kind: "note", text: "You have used all your steps." });
	});

	it("redacts secrets in every text: what was asked, written, the arguments and the result", () => {
		const secret = "sk-abcdefghijklmnop123456";
		const entries = buildEntries([
			{ role: "user", content: `use ${secret}` },
			{
				role: "assistant",
				content: `I have ${secret}`,
				tool_calls: [
					{
						id: "a",
						type: "function",
						function: { name: "srv_do", arguments: JSON.stringify({ password: "hunter2" }) },
					},
				],
			},
			result("a", `Authorization: Bearer ${secret}`),
		]);
		const all = JSON.stringify(entries);
		expect(all).not.toContain(secret);
		expect(all).not.toContain("hunter2");
		expect(all).toContain("<redacted>");
	});

	it("drops terminal colour codes", () => {
		const esc = String.fromCharCode(27);
		expect(cleanText(`${esc}[2m  - navigating${esc}[22m`)).toBe("  - navigating");
	});

	it("never cuts a character in half", () => {
		const text = `${"a".repeat(9)}😀tail`;
		expect(cleanText(text, 10)).toBe(`${"a".repeat(9)}…`);
		expect(cleanText("lone \uD800 one")).toBe("lone  one");
	});
});

describe("capEntries", () => {
	const call = (id: string, result: string) =>
		({
			kind: "call" as const,
			id,
			tool: "t",
			label: "call t",
			args: "{}",
			outcome: "ok" as const,
			result,
		}) as const;

	it("leaves a small transcript alone", () => {
		const entries = [call("a", "x")];
		expect(capEntries(entries, 1000)).toEqual({ entries, truncated: false });
	});

	it("drops the oldest results' text first, and says which", () => {
		const { entries, truncated } = capEntries(
			[call("a", "x".repeat(60)), call("b", "y".repeat(60))],
			100
		);
		expect(truncated).toBe(true);
		expect(entries[0]).toMatchObject({ result: "", dropped: true });
		expect(entries[1]).toMatchObject({ result: "y".repeat(60) });
		expect(entries[1]).not.toHaveProperty("dropped");
	});

	it("keeps every step and the answer however much was written", () => {
		const { entries } = capEntries(
			[
				{ kind: "asked", text: "q".repeat(500) },
				call("a", "x".repeat(500)),
				{ kind: "wrote", text: "the answer" },
			],
			100
		);
		expect(entries).toHaveLength(3);
		expect(entries[2]).toEqual({ kind: "wrote", text: "the answer" });
		const size = JSON.stringify(entries).length;
		expect(size).toBeLessThan(500);
	});

	it("stays within its cap for a run of many large results", () => {
		const entries = Array.from({ length: 200 }, (_, i) => call(`c${i}`, "z".repeat(20_000)));
		const { entries: out } = capEntries(entries);
		const total = out.reduce((n, e) => n + (e.kind === "call" ? (e.result?.length ?? 0) : 0), 0);
		expect(total).toBeLessThanOrEqual(1_000_000);
		expect(out).toHaveLength(200);
	});
});

describe("credentials in a transcript", () => {
	const kept = (content: string) => {
		const [entry] = buildEntries([calls(["a", "srv_do"]), result("a", content)]);
		return entry.kind === "call" ? (entry.result ?? "") : "";
	};
	const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl";

	it.each([
		['{"access_token": "s3cretvalue"}', "s3cretvalue"],
		['{"refresh_token":"s3cretvalue"}', "s3cretvalue"],
		['{"client_secret": "s3cret value"}', "s3cret value"],
		['{"x-api-key": "s3cretvalue"}', "s3cretvalue"],
		['{"accessTokenValue": "s3cretvalue"}', "s3cretvalue"],
		['{"password":"abc\\"s3cretvalue"}', "s3cretvalue"],
		[JSON.stringify({ body: JSON.stringify({ password: "s3cretvalue" }) }), "s3cretvalue"],
		[JSON.stringify(JSON.stringify({ a: JSON.stringify({ token: "s3cretvalue" }) })), "s3cret"],
		['{"password": "s3cret value cut off', "s3cret"],
		["Authorization: Basic dXNlcjpzM2NyZXQ=", "dXNlcjpzM2NyZXQ"],
		['{"Authorization": "Basic dXNlcjpzM2NyZXQ="}', "dXNlcjpzM2NyZXQ"],
		["Authorization: Bearer abcdefgh12345678", "abcdefgh12345678"],
		["git clone https://user:s3cretvalue@example.test/x.git", "s3cretvalue"],
		["postgres://:s3cretvalue@db.example.test/x", "s3cretvalue"],
		[`got ${jwt} back`, jwt.slice(-12)],
		["key AKIAABCDEFGHIJKLMNOP", "AKIAABCDEFGHIJKLMNOP"],
		["glpat-abcdefghij1234567890", "abcdefghij"],
		["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIbPxRfiCY", "wJalrXUtnFEMI"],
		["xoxb-1234567890-abcdefgh", "abcdefgh"],
		["AIzaSyA1234567890abcdefghijklmnopqrstu", "SyA1234567890"],
		["hf_abcdefghijklmnop sk-abcdefghijklmnop ghs_abcdefghijklmnop", "abcdefghijklmnop"],
	])("leaves no secret of %s", (content, secret) => {
		expect(kept(content)).toContain("<redacted>");
		expect(kept(content)).not.toContain(secret);
	});

	it.each([
		"Reset your password in settings. The token expires after an hour.",
		"Basic understanding of OAuth is assumed; bearer tokens are explained below.",
		"Passwords, secrets and API keys belong in a vault.",
		'{"max_tokens": 4096, "password_required": true, "tokens_used": 12}',
		"See https://example.test:8443/a@b and mailto:someone@example.test",
		"The task-runner and risk-assessment pages.",
	])("leaves prose alone: %s", (content) => {
		expect(kept(content)).toBe(content);
	});

	it("takes no longer than its length on hostile input", () => {
		const units = ['token="', '\\"token\\":\\"', '"token":"', "eyJ-", "a://a:", "password ", '"'];
		const started = Date.now();
		for (const unit of units) cleanText(unit.repeat(Math.ceil(200_000 / unit.length)));
		expect(Date.now() - started).toBeLessThan(3_000);
	});

	it("drops what the loop's cut left of a secret at either side", () => {
		const truncate = makeTruncator(12_000, 8_000, 3_000);
		const key = `ghp_${"A1b2C3d4".repeat(5)}`;
		// One across the end of the head (only its first characters survive the cut), one across
		// the start of the tail (only its last, with no prefix to know it by).
		const head = `${"line\n".repeat(1_598)}k: ${key}`;
		const long = `${head.padEnd(20_000, "x\n")}${key}${"\nline".repeat(594)}`;
		const cut = truncate(long);
		expect(cut).toContain("ghp_A");
		const text = kept(cut);
		expect(text).toContain("...(truncated)...");
		expect(text).not.toContain("ghp_");
		expect(text).not.toContain("C3d4A1b2");
	});
});

describe("ordinary text that holds one of the loop's marks", () => {
	const kept = (content: string) => {
		const [entry] = buildEntries([calls(["a", "srv_do"]), result("a", content)]);
		return entry.kind === "call" ? (entry.result ?? "") : "";
	};

	it("is redacted and capped like any other when it does not end with the compaction note", () => {
		const text = kept(`first\n…(see below)\npassword=hunter2\n${"x".repeat(100_000)}`);
		expect(text).not.toContain("hunter2");
		expect(text.length).toBeLessThanOrEqual(20_001);
	});

	it("keeps the note of a result compaction cut, and drops the line at its cut", () => {
		const long = `start\nk: ghp_A1b2\n…(1234 characters of an earlier result left out)`;
		expect(kept(long)).toBe("start\n…(1234 characters of an earlier result left out)");
	});

	it("is capped as a whole around the truncation mark", () => {
		const half = "line\n".repeat(30_000);
		expect(kept(`${half}\n...(truncated)...\n${half}`).length).toBeLessThanOrEqual(20_001);
	});

	it("drops the end of a key whose start the cut took", () => {
		const text = kept(
			"out\n\n...(truncated)...\nx\nMIIEsecretbody\n-----END RSA PRIVATE KEY-----\ndone"
		);
		expect(text).not.toContain("MIIEsecretbody");
		expect(text).toContain("done");
	});
});
