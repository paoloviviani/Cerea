/**
 * What the loop tells the model about progress: what a click changed, a toggle that opens and
 * closes, a repeated action that goes nowhere, and a write that nobody saw go through.
 */
import { describe, expect, it } from "vitest";
import { FAKE_BROWSER_KEY, FakeBrowserRuntime, type FakePage } from "./fakeRuntime";
import { answerTurn, callTurn, scriptedModel, toolTexts, type ScriptedTurn } from "./fakeModel";
import { runBrowseLoop, type LoopDeps } from "./loop";
import type { ApprovalAsk } from "./approvals";

const URL_FORM = "https://app.example.com/project";
const LONG = "Alpha Platform (2026-09) work item 1: reviewed scope. ".repeat(4).trim();

/** A project page: a description field, an Actions button that toggles a menu with Save and Back. */
const app = (saveToast: string | undefined): FakePage[] => {
	const menu = [
		{
			ref: "e3",
			role: "link",
			name: "Save",
			onClick: saveToast ? { toast: saveToast } : {},
		},
		{ ref: "e4", role: "link", name: "Back", onClick: { goto: "list" } },
	];
	return [
		{
			id: "form",
			url: URL_FORM,
			title: "Project",
			elements: [
				{ ref: "e1", role: "textbox", name: "Description", value: "old" },
				{ ref: "e2", role: "button", name: "Actions", onClick: { toggle: menu } },
				{ ref: "e5", role: "button", name: "Info", onClick: {} },
			],
		},
		{ id: "list", url: "https://app.example.com/list", title: "List", elements: [] },
	];
};

const budgets = { maxSteps: 30, maxTokens: 500_000, maxSeconds: 120 };

function run(opts: { toast?: string; script: ScriptedTurn[] }) {
	const runtime = new FakeBrowserRuntime(app(opts.toast), "form");
	const model = scriptedModel(opts.script);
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
		budgets,
	};
	return { runtime, model, asks, go: () => runBrowseLoop({ goal: "save the description" }, deps) };
}

/** The messages of the model's last request. */
const lastMessages = (model: ReturnType<typeof scriptedModel>) => {
	const last = model.requests.at(-1);
	if (!last) throw new Error("the model was never asked");
	return last.messages;
};

const click = (ref: string) => callTurn("act", { actions: [{ type: "click", ref }] });

describe("what a click changed", () => {
	it("says that a menu opened, with its items, and that it closed again", async () => {
		const t = run({ script: [click("e2"), click("e2"), answerTurn("done")] });
		await t.go();
		const texts = toolTexts(lastMessages(t.model));
		expect(texts.join("\n")).toMatch(/opened: 2 items appeared \(Save, Back\)/);
		expect(texts.join("\n")).toMatch(/closed: 2 items went away \(Save, Back\)/);
	});

	it("says when nothing changed on the page", async () => {
		const t = run({ script: [click("e5"), answerTurn("done")] });
		await t.go();
		expect(toolTexts(lastMessages(t.model)).join("\n")).toMatch(/nothing changed on the page/);
	});

	it("says where a click navigated to", async () => {
		const t = run({ script: [click("e2"), click("e4"), answerTurn("done")] });
		await t.go();
		expect(toolTexts(lastMessages(t.model)).join("\n")).toMatch(
			/navigated to https:\/\/app\.example\.com\/list/
		);
	});
});

describe("the same click again", () => {
	it("tells the model it opens and closes, after the second click in a row", async () => {
		const t = run({ script: [click("e2"), click("e2"), answerTurn("done")] });
		await t.go();
		const all = toolTexts(lastMessages(t.model)).join("\n");
		expect(all).toMatch(
			/you clicked "Actions" 2× in a row: it opens and closes; after opening it, click an item in it/
		);
	});

	it("refuses the fourth identical click and runs nothing, letting the model choose again", async () => {
		const t = run({
			script: [click("e2"), click("e2"), click("e2"), click("e2"), click("e3"), answerTurn("ok")],
		});
		const result = await t.go();
		const clicksOnActions = t.runtime.performed.filter((a) => a.type === "click" && a.ref === "e2");
		expect(clicksOnActions).toHaveLength(3);
		const all = toolTexts(lastMessages(t.model)).join("\n");
		expect(all).toMatch(/Not run: you clicked "Actions" 3× in a row: it opens and closes/);
		expect(result.stopped_reason).toBeUndefined();
	});

	it("does not refuse a repeat that made progress or was interleaved with something else", async () => {
		const t = run({
			script: [
				click("e2"),
				click("e5"),
				click("e2"),
				click("e5"),
				click("e2"),
				click("e5"),
				answerTurn("ok"),
			],
		});
		await t.go();
		expect(t.runtime.performed.filter((a) => a.type === "click")).toHaveLength(6);
		expect(toolTexts(lastMessages(t.model)).join("\n")).not.toMatch(/Not run:/);
	});

	it("says a click that never changes anything did nothing, and refuses it after three", async () => {
		const t = run({
			script: [click("e5"), click("e5"), click("e5"), click("e5"), answerTurn("ok")],
		});
		await t.go();
		const all = toolTexts(lastMessages(t.model)).join("\n");
		expect(all).toMatch(/you clicked "Info" 2× in a row and nothing changed on the page/);
		expect(all).toMatch(/Not run: you clicked "Info" 3× in a row/);
		expect(t.runtime.performed.filter((a) => a.type === "click")).toHaveLength(3);
	});
});

const fillAndSave = (): ScriptedTurn[] => [
	callTurn("act", { actions: [{ type: "fill", ref: "e1", text: LONG }] }),
	click("e2"),
	click("e3"),
];

describe("a write is only done with evidence", () => {
	it("marks a Save with no confirmation as clicked, not confirmed, and asks the model to check once", async () => {
		const t = run({
			script: [...fillAndSave(), answerTurn("Saved."), answerTurn("Saved, I think.")],
		});
		const result = await t.go();
		expect(t.asks).toHaveLength(1);
		expect(result.writes).toEqual([{ action: expect.stringContaining("Save"), confirmed: false }]);
		expect(result.result).toMatch(/Not confirmed: .*Save.* was clicked/);
		expect(result.trace?.steps.find((s) => s.write)?.write).toEqual({ confirmed: false });
		// The model was asked to check before the loop took its report.
		const asked = lastMessages(t.model).filter((m) => m.role === "user");
		expect(JSON.stringify(asked)).toMatch(/Before you report/);
		// The act result said so right away.
		expect(toolTexts(lastMessages(t.model)).join("\n")).toMatch(
			/not confirmed yet: the page showed no success message/
		);
	});

	it("confirms a write by a success message the page showed after it", async () => {
		const t = run({
			toast: "Successfully saved.",
			script: [...fillAndSave(), answerTurn("Saved.")],
		});
		const result = await t.go();
		expect(result.writes).toEqual([
			{ action: expect.stringContaining("Save"), confirmed: true, evidence: "toast" },
		]);
		expect(result.result).toMatch(/Confirmed: .*the page showed "Successfully saved\."/);
		expect(result.trace?.steps.find((s) => s.write)?.write).toEqual({
			confirmed: true,
			evidence: "toast",
		});
		// Nothing to verify, so the model was not asked again.
		expect(JSON.stringify(lastMessages(t.model).filter((m) => m.role === "user"))).not.toMatch(
			/Before you report/
		);
	});

	it("does not take a message that was on the page before the commit for a confirmation", async () => {
		// The same text is on the page already: "Saved." is not news after the click.
		const runtime = new FakeBrowserRuntime(
			[
				{
					id: "form",
					url: URL_FORM,
					title: "Project",
					elements: [
						{ ref: "e1", role: "textbox", name: "Description", value: "old" },
						{ ref: "e3", role: "button", name: "Save", onClick: {} },
						{ ref: "e9", role: "status", name: "Draft saved." },
					],
				},
			],
			"form"
		);
		const model = scriptedModel([click("e3"), answerTurn("Saved."), answerTurn("Saved.")]);
		const result = await runBrowseLoop(
			{ goal: "save" },
			{
				runtime,
				grantKey: FAKE_BROWSER_KEY,
				complete: model.complete,
				approve: async () => ({ verdict: "approved", id: "a1" }),
				rules: { allow: [], deny: [] },
				ceiling: "ask",
				budgets,
			}
		);
		expect(result.writes?.[0]?.confirmed).toBe(false);
	});

	it("confirms a write by reading the value back after the page was loaded again", async () => {
		const t = run({
			script: [
				...fillAndSave(),
				callTurn("act", { actions: [{ type: "navigate", url: URL_FORM }] }),
				callTurn("snapshot", {}),
				answerTurn("Saved and verified."),
			],
		});
		const result = await t.go();
		expect(result.writes).toEqual([
			{ action: expect.stringContaining("Save"), confirmed: true, evidence: "reread" },
		]);
		expect(result.result).toMatch(/read back from the page after loading it again/);
	});

	it("does not take a read of the same, unloaded page for a re-read", async () => {
		const t = run({
			script: [
				...fillAndSave(),
				callTurn("snapshot", {}),
				answerTurn("Saved."),
				answerTurn("Saved."),
			],
		});
		const result = await t.go();
		expect(result.writes?.[0]?.confirmed).toBe(false);
	});
});

describe("two tools in one turn", () => {
	it("keeps the page the first one read when the second one also shows a page", async () => {
		// A model that asks to look at the page and to open the menu in one turn: the look must reach
		// it, not be cut down as an "earlier page" the moment the click's page is added.
		const t = run({
			script: [
				{
					content: null,
					finishReason: "tool_calls",
					totalTokens: 100,
					toolCalls: [
						{ id: "read", name: "snapshot", arguments: "{}" },
						{
							id: "act",
							name: "act",
							arguments: JSON.stringify({ actions: [{ type: "click", ref: "e2" }] }),
						},
					],
				},
				answerTurn("done"),
			],
		});
		await t.go();
		const seen = lastMessages(t.model).filter((m) => m.role === "tool");
		const read = seen.find((m) => m.tool_call_id === "read");
		expect(String(read?.content)).not.toMatch(/earlier page state removed/);
		expect(String(read?.content)).toMatch(/untrusted_page_content/);
	});
});

describe("what the model asked to read", () => {
	it("is still there after the model has moved to another page", async () => {
		// Read the text on one page, go to another, and use it there: the reading is not cut down
		// with the page states, or the model writes what it can no longer see.
		const runtime = new FakeBrowserRuntime(
			[
				{
					id: "a",
					url: "https://app.example.com/a",
					title: "A",
					elements: [{ ref: "e1", role: "link", name: "Next", onClick: { goto: "b" } }],
					extract: { tables: [], lists: [], text: "THE FULL SEPTEMBER TEXT" },
				},
				{
					id: "b",
					url: "https://app.example.com/b",
					title: "B",
					elements: [{ ref: "e1", role: "textbox", name: "Field" }],
				},
			],
			"a"
		);
		const model = scriptedModel([
			callTurn("extract", { mode: "text" }),
			click("e1"),
			callTurn("snapshot", {}),
			answerTurn("done"),
		]);
		await runBrowseLoop(
			{ goal: "copy it" },
			{
				runtime,
				grantKey: FAKE_BROWSER_KEY,
				complete: model.complete,
				approve: async () => ({ verdict: "approved", id: "a1" }),
				rules: { allow: [], deny: [] },
				ceiling: "ask",
				budgets,
			}
		);
		const tools = toolTexts(lastMessages(model)).join("\n");
		expect(tools).toContain("THE FULL SEPTEMBER TEXT");
	});
});
