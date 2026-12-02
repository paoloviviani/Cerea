/**
 * Copy by reference: `fill {from: "read N"}` types the exact value of a field the task read, so a
 * long text is never retyped by the model. The loop substitutes it; the runtime still gets text.
 */
import { describe, expect, it } from "vitest";
import { FAKE_BROWSER_KEY, FakeBrowserRuntime } from "./fakeRuntime";
import { answerTurn, callTurn, scriptedModel, toolTexts, type ScriptedTurn } from "./fakeModel";
import { runBrowseLoop, type LoopDeps } from "./loop";
import type { ApprovalAsk } from "./approvals";

/** A text of exactly `length` characters with tabs, CRLF and LF, non-ASCII and an emoji. */
const value = (length: number): string => {
	const unit = "T2.2\tèè già così: 日本語 🚀 “quoted” <a> & b   \r\nsecond\nline  \n\n";
	let out = "";
	while (out.length < length) out += unit;
	// Cut on a code point so the text stays valid.
	let cut = out.slice(0, length);
	if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1) + ".";
	return cut.padEnd(length, ".");
};

function run(text: string, script: ScriptedTurn[]) {
	const runtime = new FakeBrowserRuntime(
		[
			{
				id: "p",
				url: "https://app.example.com/",
				title: "App",
				elements: [
					{ ref: "e1", role: "textbox", name: "Source", value: "" },
					{ ref: "e2", role: "textbox", name: "Target", value: "" },
				],
				extract: { tables: [], lists: [], text },
			},
		],
		"p"
	);
	const model = scriptedModel(script);
	const asks: ApprovalAsk[] = [];
	const deps: LoopDeps = {
		runtime,
		grantKey: FAKE_BROWSER_KEY,
		complete: model.complete,
		approve: async (ask) => {
			asks.push(ask);
			return { verdict: "approved", id: `a${asks.length}` };
		},
		rules: { allow: [], deny: [] },
		ceiling: "ask",
		budgets: { maxSteps: 40, maxTokens: 900_000, maxSeconds: 120 },
	};
	return { runtime, model, asks, go: () => runBrowseLoop({ goal: "copy it" }, deps) };
}
const act = (...actions: Array<Record<string, unknown>>) => callTurn("act", { actions });
const extract = () => callTurn("extract", { ref: "e1" });

describe("fill from a read", () => {
	for (const len of [1000, 5000, 10000]) {
		it(`types the exact value of a ${len}-character read, whatever the model was shown`, async () => {
			const text = value(len);
			const t = run(text, [
				extract(),
				act({ type: "fill", ref: "e2", from: "read 1" }),
				answerTurn("done"),
			]);
			const result = await t.go();
			expect(result.stopped_reason).toBeUndefined();
			expect(t.runtime.performed).toEqual([{ type: "fill", ref: "e2", text }]);
			// The model is told the read's number, and that the value is kept.
			expect(toolTexts(t.model.requests[1].messages).join("\n")).toMatch(
				new RegExp(`Read 1: .*\\(${len} characters\\)`)
			);
		});
	}

	it("takes the newest number for a second read, and 'read 1' or '1' alike", async () => {
		const t = run(value(100), [
			extract(),
			extract(),
			act({ type: "fill", ref: "e2", from: "2" }, { type: "fill", ref: "e1", from: "Read 1" }),
			answerTurn("done"),
		]);
		await t.go();
		expect(t.runtime.performed).toHaveLength(2);
	});

	it("refuses an unknown or evicted read with a reason, and runs nothing", async () => {
		const reads = Array.from({ length: 9 }, () => extract());
		const t = run(value(50), [
			...reads,
			act({ type: "fill", ref: "e2", from: "read 1" }),
			act({ type: "fill", ref: "e2", from: "read 99" }),
			answerTurn("done"),
		]);
		await t.go();
		expect(t.runtime.performed).toEqual([]);
		const seen = toolTexts(t.model.requests.at(-1)?.messages ?? []).join("\n");
		expect(seen).toMatch(/there is no .*read 1.*\(only the last 8 field reads are kept/);
		expect(seen).toMatch(/Read the field again with extract/);
	});

	it("keeps the eighth most recent: read 2 still fills after nine reads", async () => {
		const t = run(value(50), [
			...Array.from({ length: 9 }, () => extract()),
			act({ type: "fill", ref: "e2", from: "read 2" }),
			answerTurn("done"),
		]);
		await t.go();
		expect(t.runtime.performed).toHaveLength(1);
	});

	it("refuses text and from together, and from on another action", async () => {
		const t = run(value(50), [
			extract(),
			act({ type: "fill", ref: "e2", text: "x", from: "read 1" }),
			act({ type: "click", ref: "e2", from: "read 1" }),
			answerTurn("done"),
		]);
		await t.go();
		expect(t.runtime.performed).toEqual([]);
		const seen = toolTexts(t.model.requests.at(-1)?.messages ?? []).join("\n");
		expect(seen).toMatch(/either text or from, not both/);
		expect(seen).toMatch(/`from` is only for fill/);
	});

	it("is classified and approved exactly like the same fill with literal text, and the card has no text", async () => {
		const text = value(300);
		const literal = run(text, [
			extract(),
			act({ type: "fill", ref: "e2", text, submit: true }),
			answerTurn("done"),
		]);
		await literal.go();
		const byRef = run(text, [
			extract(),
			act({ type: "fill", ref: "e2", from: "read 1", submit: true }),
			answerTurn("done"),
		]);
		const result = await byRef.go();
		expect(literal.asks).toHaveLength(1);
		expect(byRef.asks).toHaveLength(1);
		expect(byRef.asks[0].sentence).toBe(literal.asks[0].sentence);
		expect(byRef.asks[0].sentence).not.toContain("second");
		expect(byRef.asks[0].action).toEqual(literal.asks[0].action);
		expect(byRef.runtime.performed).toEqual(literal.runtime.performed);
		// Nothing of the value is in the trace: the length only.
		expect(JSON.stringify(result.trace)).not.toContain("quoted");
		expect(JSON.stringify(result.trace)).toMatch(/300 characters/);
	});
});
