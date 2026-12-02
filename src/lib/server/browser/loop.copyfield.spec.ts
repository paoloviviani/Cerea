/**
 * The month-to-month copy task that looped (the report of 2026-12-02): copy, cut and paste are
 * refused without a card, an Enter the user approved is not asked again for the same field, a
 * dropdown toggle that is a `javascript:` link is clicked, and a task that goes round in a circle
 * stops with its reason.
 */
import { describe, expect, it } from "vitest";
import { FAKE_BROWSER_KEY, FakeBrowserRuntime, type FakePage } from "./fakeRuntime";
import { answerTurn, callTurn, scriptedModel, toolTexts, type ScriptedTurn } from "./fakeModel";
import { runBrowseLoop, type LoopDeps } from "./loop";
import type { ApprovalAsk } from "./approvals";

const page = (extra: FakePage["elements"] = []): FakePage[] => [
	{
		id: "form",
		url: "https://app.example.com/project",
		title: "Project",
		elements: [
			{ ref: "e1", role: "textbox", name: "Max 1000 characters", value: "" },
			{ ref: "e2", role: "textbox", name: "", value: "October-2026" },
			{ ref: "e3", role: "button", name: "Oct", onClick: {} },
			{ ref: "e4", role: "button", name: "Nov", onClick: {} },
			...extra,
		],
	},
];

function run(script: ScriptedTurn[], extra: FakePage["elements"] = []) {
	const runtime = new FakeBrowserRuntime(page(extra), "form");
	const model = scriptedModel(script);
	const asks: ApprovalAsk[] = [];
	const deps: LoopDeps = {
		runtime,
		grantKey: FAKE_BROWSER_KEY,
		complete: model.complete,
		approve: async (ask) => {
			asks.push(ask);
			return { verdict: "approved", id: `approval-${asks.length}` };
		},
		rules: { allow: [], deny: [] },
		ceiling: "ask",
		budgets: { maxSteps: 40, maxTokens: 500_000, maxSeconds: 120 },
	};
	return { runtime, model, asks, go: () => runBrowseLoop({ goal: "copy the text" }, deps) };
}

const act = (...actions: Array<Record<string, unknown>>) => callTurn("act", { actions });
const click = (ref: string) => ({ type: "click", ref });

describe("clipboard shortcuts", () => {
	it("are refused with a reason and no card, and never reach the browser", async () => {
		const t = run([
			act({ type: "press", key: "Control+v", ref: "e1" }),
			act({ type: "press", key: "Meta+c" }),
			answerTurn("done"),
		]);
		await t.go();
		expect(t.asks).toEqual([]);
		expect(t.runtime.performed).toEqual([]);
		expect(toolTexts(t.model.requests[t.model.requests.length - 1].messages).join("\n")).toMatch(
			/Copy, cut and paste are not available/
		);
	});
});

describe("Enter in a field the user already approved it for", () => {
	it("is asked once for the task, however often the model presses it", async () => {
		const enter = { type: "press", key: "Enter", ref: "e2" };
		const t = run([
			act(enter),
			act(click("e3")),
			act(enter),
			act(click("e4")),
			act(enter),
			answerTurn("done"),
		]);
		const result = await t.go();
		expect(result.stopped_reason).toBeUndefined();
		expect(t.asks).toHaveLength(1);
		expect(t.runtime.performed.filter((a) => a.type === "press")).toHaveLength(3);
	});
});

describe("a dropdown toggle that is a link in markup only", () => {
	it("is clicked: a javascript: address is not a refusal", async () => {
		const t = run(
			[act(click("e5")), answerTurn("done")],
			[{ ref: "e5", role: "link", name: "Actions", href: "javascript:void(0)", onClick: {} }]
		);
		const result = await t.go();
		expect(result.stopped_reason).toBeUndefined();
		expect(t.asks).toEqual([]);
		expect(t.runtime.performed).toEqual([{ type: "click", ref: "e5" }]);
	});

	it("but navigating to a javascript: address is still refused", async () => {
		const t = run([act({ type: "navigate", url: "javascript:alert(1)" }), answerTurn("done")]);
		await t.go();
		expect(t.runtime.performed).toEqual([]);
	});
});

describe("a task that goes round in a circle", () => {
	it("stops with its reason after three rounds, instead of using every step", async () => {
		const round = [act(click("e3")), act(click("e4"))];
		const t = run([...round, ...round, ...round, ...round, ...round, answerTurn("done")]);
		const result = await t.go();
		expect(result.stopped_reason).toBe("stalled");
		expect(result.stop_note).toMatch(/same 2 steps were done 3 times/);
		// Six actions were asked for; the sixth is the one that showed the circle, and was not run.
		expect(t.runtime.performed).toHaveLength(5);
	});

	it("does not stop a task whose rounds change the page", async () => {
		const runtime = new FakeBrowserRuntime(page(), "form");
		void runtime;
		const t = run([
			act(click("e3")),
			act({ type: "fill", ref: "e1", text: "one" }),
			act(click("e3")),
			act({ type: "fill", ref: "e1", text: "two" }),
			act(click("e3")),
			act({ type: "fill", ref: "e1", text: "three" }),
			answerTurn("done"),
		]);
		const result = await t.go();
		expect(result.stopped_reason).toBeUndefined();
	});
});

describe("a picker that is typed into", () => {
	it("is told that Enter changed nothing but the field, for a fill and for the key", async () => {
		const t = run([
			act({ type: "fill", ref: "e2", text: "November-2026", submit: true }),
			act({ type: "press", key: "Enter", ref: "e2" }),
			answerTurn("done"),
		]);
		await t.go();
		const seen = toolTexts(t.model.requests[t.model.requests.length - 1].messages).join("\n");
		expect(seen.match(/Enter changed nothing on the page except this field/g)).toHaveLength(2);
		expect(seen).toMatch(/click the field, click the option you want/);
	});

	it("is not told so when Enter changed something else on the page", async () => {
		// The search box reveals a result list: the page took the Enter.
		const t = run(
			[act({ type: "fill", ref: "e6", text: "x", submit: true }), answerTurn("done")],
			[
				{
					ref: "e6",
					role: "textbox",
					name: "Search",
					value: "",
					onFill: { reveal: [{ ref: "e9", role: "option", name: "Results", value: "" }] },
				},
			]
		);
		await t.go();
		const seen = toolTexts(t.model.requests[t.model.requests.length - 1].messages).join("\n");
		expect(seen).not.toMatch(/Enter changed nothing/);
	});

	it("asks the model, when a task runs out of road, which route worked and which did not", async () => {
		const round = [act(click("e3")), act(click("e4"))];
		const t = run([...round, ...round, ...round, ...round, ...round, answerTurn("done")]);
		await t.go();
		const last = t.model.requests[t.model.requests.length - 1].messages.at(-1);
		expect(JSON.stringify(last)).toMatch(/which route worked/);
	});
});
