/**
 * A copied text is done only when the target was read back (decisions of 2026-12-02): a success
 * message after a save does not say which month the text went to, and a task that has the proof
 * is told to finish instead of checking it again until its steps run out.
 */
import { describe, expect, it } from "vitest";
import { FAKE_BROWSER_KEY, FakeBrowserRuntime, type FakePage } from "./fakeRuntime";
import { answerTurn, callTurn, scriptedModel, toolTexts, type ScriptedTurn } from "./fakeModel";
import { runBrowseLoop, type LoopDeps } from "./loop";

const TEXT = "T2.2\tProvisioning of resources, è già così.\n- bullet one\n- bullet two   \n";

/** October and November of one timesheet: the month button switches pages, Save shows a toast on both. */
const timesheet = (targetReadBack: string, withQuery = false): FakePage[] => {
	const month = (id: string, other: string, base: number, extract: string): FakePage => ({
		id,
		url: `https://app.example.com/${id}`,
		title: "Timesheet",
		elements: [
			{ ref: `e${base}`, role: "textbox", name: "Description", value: "" },
			{
				ref: `e${base + 1}`,
				role: "button",
				name: other === "nov" ? "Nov" : "Oct",
				onClick: { goto: other },
			},
			{
				ref: `e${base + 2}`,
				role: "button",
				name: "Actions",
				onClick: {
					toggle: [
						{
							ref: `e${base + 3}`,
							role: "link",
							name: "Save",
							onClick: { toast: "Successfully saved." },
						},
					],
				},
			},
		],
		extract: { tables: [], lists: [], text: extract },
	});
	const pages = [month("oct", "nov", 1, TEXT), month("nov", "oct", 11, targetReadBack)];
	if (withQuery)
		pages[1].query = () => ({
			matches: [{ tag: "textarea", value: TEXT, valueLength: TEXT.length, attrs: {} }],
			total: 1,
		});
	return pages;
};

function run(script: ScriptedTurn[], targetReadBack = TEXT, withQuery = false) {
	const runtime = new FakeBrowserRuntime(timesheet(targetReadBack, withQuery), "oct");
	const model = scriptedModel(script);
	const deps: LoopDeps = {
		runtime,
		grantKey: FAKE_BROWSER_KEY,
		complete: model.complete,
		approve: async () => ({ verdict: "approved", id: "approval" }),
		rules: { allow: [], deny: [] },
		ceiling: "ask",
		budgets: { maxSteps: 40, maxTokens: 500_000, maxSeconds: 120 },
	};
	return { runtime, model, go: () => runBrowseLoop({ goal: "copy the text to November" }, deps) };
}

const act = (...actions: Array<Record<string, unknown>>) => callTurn("act", { actions });
const click = (ref: string) => act({ type: "click", ref });
const extract = (ref?: string) => callTurn("extract", ref ? { ref } : {});

/** Read October, switch to November, write the text, save: ends with the target's refs. */
const copyToNovember = (): ScriptedTurn[] => [
	extract("e1"),
	click("e2"),
	act({ type: "fill", ref: "e11", text: TEXT }),
	click("e13"),
	click("e14"),
];

describe("a task that has saved the copy and read it back", () => {
	it("is told it is done and ends as done, not at its step budget", async () => {
		const t = run([...copyToNovember(), extract("e11"), extract("e11"), extract("e11")]);
		const result = await t.go();
		expect(result.stopped_reason).toBeUndefined();
		expect(result.steps).toBeLessThan(12);
		expect(result.result).toMatch(/Confirmed: .*read back whole/);
		expect(result.writes).toEqual([
			{ action: expect.stringContaining("Save"), confirmed: true, evidence: "readback" },
		]);
		const said = JSON.stringify(t.model.requests.at(-1)?.messages);
		expect(said).toMatch(/Verified by the browser/);
	});

	it("counts a field read whole by query as the read-back", async () => {
		const t = run(
			[
				...copyToNovember(),
				callTurn("query", { selector: "textarea" }),
				callTurn("query", { selector: "textarea" }),
				callTurn("query", { selector: "textarea" }),
			],
			TEXT,
			true
		);
		const result = await t.go();
		expect(result.stopped_reason).toBeUndefined();
		expect(result.steps).toBeLessThan(12);
		expect(result.writes?.[0]).toMatchObject({ confirmed: true, evidence: "readback" });
	});

	it("goes on with a next step: a click after the proof is work, not a re-check", async () => {
		const t = run([
			...copyToNovember(),
			extract("e11"),
			click("e12"),
			extract("e1"),
			answerTurn("Copied to November, checked."),
		]);
		const result = await t.go();
		expect(result.stopped_reason).toBeUndefined();
		expect(result.result).toMatch(/^Copied to November, checked\./);
	});
});

describe("a copy that is claimed without the target read back", () => {
	it("is reported as not verified when only the toast shows it", async () => {
		const t = run([...copyToNovember(), answerTurn("Copied into November.")]);
		const result = await t.go();
		expect(result.result).toMatch(/Not verified: .*not read back/);
		expect(result.result).not.toMatch(/Confirmed:/);
		// Told right after the Save, not only when it reports.
		expect(toolTexts(t.model.requests.at(-1)?.messages ?? []).join("\n")).toMatch(
			/a message does not say where the copied text went/
		);
		expect(result.writes).toEqual([{ action: expect.stringContaining("Save"), confirmed: false }]);
		// The model was asked to read the target back before it reported.
		expect(JSON.stringify(t.model.requests.at(-1)?.messages)).toMatch(
			/read the target field whole with extract/
		);
	});

	it("is reported as not verified when the text went into the month it was read from", async () => {
		// The toast shows, the field reads back the text, and it is still October.
		const t = run([
			extract("e1"),
			act({ type: "fill", ref: "e1", text: TEXT }),
			click("e3"),
			click("e4"),
			extract("e1"),
			answerTurn("Copied into November."),
		]);
		const result = await t.go();
		expect(result.result).toMatch(/Not verified: .*same page state it was read from/);
		expect(result.result).not.toMatch(/Confirmed:/);
	});

	it("is reported as not verified when the target reads back something else", async () => {
		const t = run([...copyToNovember(), extract("e11"), answerTurn("Copied.")], TEXT.slice(0, 20));
		const result = await t.go();
		expect(result.result).toMatch(/Not verified:/);
	});
});

describe("a field of 10000 characters", () => {
	it("is read whole by extract: the model gets every character of it", async () => {
		const long = Array.from({ length: 400 }, (_, i) => `line ${i}: è già così, tab\there`)
			.join("\n")
			.slice(0, 10_000);
		expect(long.length).toBe(10_000);
		const pages = timesheet(TEXT);
		pages[0].extract = { tables: [], lists: [], text: long };
		const runtime = new FakeBrowserRuntime(pages, "oct");
		const model = scriptedModel([extract("e1"), answerTurn("read")]);
		await runBrowseLoop(
			{ goal: "read it" },
			{
				runtime,
				grantKey: FAKE_BROWSER_KEY,
				complete: model.complete,
				approve: async () => ({ verdict: "approved", id: "a" }),
				rules: { allow: [], deny: [] },
				ceiling: "ask",
				budgets: { maxSteps: 10, maxTokens: 500_000, maxSeconds: 60 },
			}
		);
		const seen = toolTexts(model.requests.at(-1)?.messages ?? []).join("\n");
		expect(seen).toContain(JSON.stringify(long).slice(1, -1));
	});
});

describe("the limit of one fill", () => {
	it("is 10000 characters: that many go to the browser, one more is refused with the limit", async () => {
		const t = run([
			act({ type: "fill", ref: "e1", text: "x".repeat(10_000) }),
			act({ type: "fill", ref: "e1", text: "x".repeat(10_001) }),
			answerTurn("done"),
		]);
		await t.go();
		expect(t.runtime.performed).toEqual([{ type: "fill", ref: "e1", text: "x".repeat(10_000) }]);
		expect(toolTexts(t.model.requests.at(-1)?.messages ?? []).join("\n")).toMatch(
			/at most 10000 character/
		);
	});
});
