/**
 * Two guards of the loop that cost a task its result: an empty reply from the model is asked
 * again once (not taken for the end), and a model that reads screenshots, which takes about twice
 * as long per step, gets a time budget 30% longer.
 */
import { describe, expect, it } from "vitest";
import { FAKE_BROWSER_KEY, FakeBrowserRuntime } from "./fakeRuntime";
import { answerTurn, callTurn, scriptedModel, type ScriptedTurn } from "./fakeModel";
import { effectiveBudgets, runBrowseLoop, systemPrompt, type LoopDeps } from "./loop";

const emptyTurn = { content: "", toolCalls: [], finishReason: "stop" as const, totalTokens: 10 };

function run(script: ScriptedTurn[], extra: Partial<LoopDeps> = {}) {
	const runtime = new FakeBrowserRuntime(
		[
			{
				id: "p",
				url: "https://app.example.com/",
				title: "App",
				elements: [{ ref: "e1", role: "button", name: "Info", onClick: {} }],
			},
		],
		"p"
	);
	const model = scriptedModel(script);
	const deps: LoopDeps = {
		runtime,
		grantKey: FAKE_BROWSER_KEY,
		complete: model.complete,
		approve: async () => ({ verdict: "approved", id: "a" }),
		rules: { allow: [], deny: [] },
		ceiling: "ask",
		budgets: { maxSteps: 40, maxTokens: 500_000, maxSeconds: 300 },
		...extra,
	};
	return { runtime, model, go: () => runBrowseLoop({ goal: "look" }, deps) };
}
const click = () => callTurn("act", { actions: [{ type: "click", ref: "e1" }] });

describe("an empty reply from the model", () => {
	it("is asked again once, and the task goes on", async () => {
		const t = run([emptyTurn, click(), answerTurn("Looked.")]);
		const result = await t.go();
		expect(result.stopped_reason).toBeUndefined();
		expect(result.result).toMatch(/^Looked\./);
		expect(t.model.requests).toHaveLength(3);
		// The retry sends the same messages.
		expect(t.model.requests[1].messages).toEqual(t.model.requests[0].messages);
	});

	it("stops with its reason when it is empty twice in a row", async () => {
		const t = run([emptyTurn, emptyTurn, answerTurn("never")]);
		const result = await t.go();
		expect(result.stopped_reason).toBe("model_error");
		expect(result.stop_note).toBe("The model returned an empty answer twice.");
	});

	it("is not counted against a later empty reply after a good turn", async () => {
		const t = run([emptyTurn, click(), emptyTurn, answerTurn("Looked.")]);
		const result = await t.go();
		expect(result.stopped_reason).toBeUndefined();
	});
});

describe("the time budget of a browser that reads screenshots", () => {
	it("is 30% longer with screenshots on, and unchanged without", () => {
		const b = { maxSteps: 40, maxTokens: 200_000, maxSeconds: 300 };
		expect(effectiveBudgets(b, false)).toEqual(b);
		expect(effectiveBudgets(b, true).maxSeconds).toBe(390);
		expect(effectiveBudgets({ ...b, maxSeconds: 125 }, true).maxSeconds).toBe(170);
		expect(systemPrompt(effectiveBudgets(b, true))).toMatch(/about 7 minutes/);
	});

	it("lets a task that has used 350 s go on with vision, and stops it without", async () => {
		for (const vision of [false, true]) {
			let clock = 0;
			const t = run(
				[
					() => {
						clock += 350_000;
						return click();
					},
					answerTurn("Looked."),
				],
				{ vision, now: () => clock }
			);
			const result = await t.go();
			if (vision) expect(result.stopped_reason).toBeUndefined();
			else {
				expect(result.stopped_reason).toBe("max_time");
				expect(result.result).toMatch(/Time budget: 300 seconds/);
			}
		}
	});

	it("says the extended budget when it runs out", async () => {
		let clock = 0;
		const t = run(
			[
				() => {
					clock += 400_000;
					return click();
				},
				answerTurn("x"),
			],
			{ vision: true, now: () => clock }
		);
		const result = await t.go();
		expect(result.stopped_reason).toBe("max_time");
		expect(result.result).toMatch(/Time budget: 390 seconds \(300 seconds plus 30%/);
	});
});

describe("pictures for a model that sees images", () => {
	const taken = async (script: ScriptedTurn[]) => {
		const t = run(script, { vision: true });
		await t.go();
		return { count: t.runtime.calls.filter((c) => c.tool === "screenshot").length };
	};

	it("takes one at the first view, and one after an act that ran", async () => {
		const a = await taken([callTurn("snapshot", {}), answerTurn("x")]);
		expect(a.count).toBe(1);
		const b = await taken([callTurn("snapshot", {}), click(), answerTurn("x")]);
		expect(b.count).toBe(2);
	});

	it("takes none after a read-only round or a snapshot that shows no change", async () => {
		const t = await taken([
			callTurn("snapshot", {}),
			callTurn("extract", {}),
			callTurn("query", { selector: "button" }),
			callTurn("snapshot", {}),
			callTurn("diff", {}),
			answerTurn("x"),
		]);
		expect(t.count).toBe(1);
	});

	it("takes none for an act that was refused before it ran", async () => {
		const t = await taken([
			callTurn("snapshot", {}),
			callTurn("act", { actions: [{ type: "press", key: "Control+v", ref: "e1" }] }),
			answerTurn("x"),
		]);
		expect(t.count).toBe(1);
	});

	it("tells a vision model it can ask for a picture, and a text model nothing about it", () => {
		const b = { maxSteps: 40, maxTokens: 200_000, maxSeconds: 300 };
		expect(systemPrompt(b, undefined, true)).toMatch(/call screenshot when you need/);
		expect(systemPrompt(b)).not.toMatch(/call screenshot when you need/);
	});
});
