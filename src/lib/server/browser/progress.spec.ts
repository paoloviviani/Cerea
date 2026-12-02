import { describe, expect, it } from "vitest";
import {
	CycleGuard,
	RepeatGuard,
	WriteTracker,
	writesReport,
	changeKind,
	describeChange,
	enterChangedNothing,
	fingerprint,
	looksLikeSuccess,
	type ChangeInfo,
} from "./progress";

const change = (over: Partial<ChangeInfo> = {}): ChangeInfo => ({
	navigated: false,
	url: "https://x.test/a",
	added: [],
	removed: [],
	changed: [],
	textAdded: [],
	textRemoved: [],
	...over,
});

describe("describeChange", () => {
	it("says a menu opened, with the new items", () => {
		expect(describeChange(change({ added: ["Save", "Back", "Delete"] }))).toBe(
			"opened: 3 items appeared (Save, Back, Delete)"
		);
	});
	it("says it closed", () => {
		expect(describeChange(change({ removed: ["Save", "Back"] }))).toBe(
			"closed: 2 items went away (Save, Back)"
		);
	});
	it("uses aria-expanded when no items came or went", () => {
		expect(changeKind(change({ expandedNow: true, expandedBefore: false }))).toBe("opened");
		expect(changeKind(change({ expandedNow: false, expandedBefore: true }))).toBe("closed");
		expect(describeChange(change({ expandedNow: true }))).toMatch(/expanded/);
	});
	it("says where it navigated, and when nothing changed", () => {
		expect(describeChange(change({ navigated: true }))).toBe("navigated to https://x.test/a");
		expect(describeChange(change())).toBe("nothing changed on the page");
	});
	it("caps the names it lists", () => {
		expect(describeChange(change({ added: ["a", "b", "c", "d", "e", "f"] }))).toBe(
			"opened: 6 items appeared (a, b, c, d, +2 more)"
		);
	});
	it("reports a text-only change, with its first line", () => {
		expect(describeChange(change({ textAdded: ["Hello"] }))).toMatch(/text changed.*Hello/);
	});
});

describe("RepeatGuard", () => {
	it("is quiet on a first click and on repeats that made progress", () => {
		const g = new RepeatGuard(3);
		g.record("click:e1", 'clicked "Next"', "A", "B", "updated");
		g.record("click:e1", 'clicked "Next"', "B", "C", "updated");
		g.record("click:e1", 'clicked "Next"', "C", "D", "updated");
		expect(g.note()).toBeUndefined();
		expect(g.refusal("click:e1")).toBeUndefined();
	});
	it("notes a toggle after two clicks, and refuses after three", () => {
		const g = new RepeatGuard(3);
		g.record("click:e1", 'clicked "Actions"', "A", "B", "opened");
		expect(g.note()).toBeUndefined();
		g.record("click:e1", 'clicked "Actions"', "B", "A", "closed");
		expect(g.note()).toMatch(/clicked "Actions" 2× in a row: it opens and closes; after opening/);
		expect(g.refusal("click:e1")).toBeUndefined();
		g.record("click:e1", 'clicked "Actions"', "A", "B", "opened");
		expect(g.refusal("click:e1")).toMatch(/^Not run: you clicked "Actions" 3× in a row/);
		// A different action is not refused, and a reset forgets the run.
		expect(g.refusal("click:e2")).toBeUndefined();
		g.reset();
		expect(g.refusal("click:e1")).toBeUndefined();
	});
	it("says nothing changed for a click that does nothing", () => {
		const g = new RepeatGuard(3);
		g.record("click:e1", 'clicked "Info"', "A", "A", "none");
		g.record("click:e1", 'clicked "Info"', "A", "A", "none");
		expect(g.note()).toMatch(/nothing changed on the page/);
	});
	it("starts a new run when the action differs", () => {
		const g = new RepeatGuard(3);
		for (let i = 0; i < 3; i += 1) g.record("click:e1", "x", "A", "A", "none");
		g.record("click:e2", "y", "A", "A", "none");
		expect(g.refusal("click:e1")).toBeUndefined();
		expect(g.count).toBe(1);
	});
});

describe("WriteTracker", () => {
	it("reads success lines, not failures or other text", () => {
		expect(looksLikeSuccess("Successfully saved.")).toBe(true);
		expect(looksLikeSuccess("Your changes have been saved")).toBe(true);
		expect(looksLikeSuccess("Not saved")).toBe(false);
		expect(looksLikeSuccess("Saving failed: error 500")).toBe(false);
		expect(looksLikeSuccess("Project Timesheet")).toBe(false);
		expect(looksLikeSuccess("")).toBe(false);
	});
	it("confirms with a new success line, never with one that was already there", () => {
		const t = new WriteTracker();
		t.commit("Click Save", ['text "Draft saved."'], false);
		expect(t.observeLines(['text "Draft saved."'])).toBeUndefined();
		expect(t.unconfirmed).toHaveLength(1);
		expect(t.observeLines(['text "Successfully saved."'])).toBe("Successfully saved.");
		expect(t.records[0]).toMatchObject({ confirmed: true, evidence: "toast" });
	});
	it("confirms by a re-read only after the page was loaded again, and only with the written value", () => {
		const t = new WriteTracker();
		t.noteFill("the new description text");
		t.commit("Click Save", [], false);
		t.observeRead('textbox "Description" value="the new description text"');
		expect(t.unconfirmed).toHaveLength(1);
		t.noteLoad();
		t.observeRead('textbox "Description" value="something else"');
		expect(t.unconfirmed).toHaveLength(1);
		t.observeRead('textbox "Description" value="the new description text"');
		expect(t.records[0]).toMatchObject({ confirmed: true, evidence: "reread" });
	});
	it("cannot re-read a write that typed nothing", () => {
		const t = new WriteTracker();
		t.commit("Click Send", [], true);
		t.observeRead("anything at all");
		expect(t.unconfirmed).toHaveLength(1);
	});
});

describe("fingerprint", () => {
	it("is equal for the same parts in any order and differs otherwise", () => {
		expect(fingerprint(["a", "b"])).toBe(fingerprint(["b", "a"]));
		expect(fingerprint(["a", "b"])).not.toBe(fingerprint(["a", "c"]));
		expect(fingerprint([])).not.toBe(fingerprint(["a"]));
	});
});

describe("CycleGuard", () => {
	const feed = (guard: CycleGuard, rounds: string[][], state = "s") => {
		let out: number | undefined;
		for (const round of rounds) for (const key of round) out = guard.record(key, state) ?? out;
		return out;
	};
	it("sees a round of two actions done three times on the same page", () => {
		const g = new CycleGuard(3);
		expect(
			feed(g, [
				["a", "b"],
				["a", "b"],
			])
		).toBeUndefined();
		expect(g.record("a", "s")).toBeUndefined();
		expect(g.record("b", "s")).toBe(2);
	});
	it("sees a long round (the copy task's ten steps)", () => {
		const round = [
			"month",
			"oct",
			"field",
			"ctrl+a",
			"ctrl+c",
			"month",
			"nov",
			"field",
			"ctrl+a",
			"ctrl+v",
		];
		expect(feed(new CycleGuard(3), [round, round, round])).toBe(10);
	});
	it("does not see a circle when the page state moved on", () => {
		const g = new CycleGuard(3);
		const states = ["1", "2", "3"];
		let seen: number | undefined;
		for (const state of states) for (const key of ["a", "b"]) seen = g.record(key, state) ?? seen;
		expect(seen).toBeUndefined();
	});
	it("does not see one when the actions differ round to round", () => {
		expect(
			feed(new CycleGuard(3), [
				["a", "b"],
				["a", "c"],
				["a", "b"],
			])
		).toBeUndefined();
	});
	it("forgets after a reset", () => {
		const g = new CycleGuard(3);
		feed(g, [
			["a", "b"],
			["a", "b"],
		]);
		g.reset();
		expect(feed(g, [["a", "b"]])).toBeUndefined();
	});
});

describe("enterChangedNothing", () => {
	const none = {
		navigated: false,
		url: "",
		added: [],
		removed: [],
		changed: [],
		textAdded: [],
		textRemoved: [],
	};
	it("is true when nothing changed, or only the field typed in", () => {
		expect(enterChangedNothing(none, "e2")).toBe(true);
		expect(enterChangedNothing(none, undefined)).toBe(true);
		expect(enterChangedNothing({ ...none, changed: ['[e2] textbox value="Nov"'] }, "e2")).toBe(
			true
		);
	});
	it("is false when the page took the Enter", () => {
		expect(enterChangedNothing({ ...none, navigated: true }, "e2")).toBe(false);
		expect(enterChangedNothing({ ...none, added: ["Results"] }, "e2")).toBe(false);
		expect(enterChangedNothing({ ...none, removed: ["Form"] }, "e2")).toBe(false);
		expect(enterChangedNothing({ ...none, textAdded: ["Saved"] }, "e2")).toBe(false);
		expect(enterChangedNothing({ ...none, changed: ['[e5] textbox value="x"'] }, "e2")).toBe(false);
		expect(enterChangedNothing({ ...none, changed: ['[e2] textbox value="x"'] }, undefined)).toBe(
			false
		);
	});
});

describe("WriteTracker: a copied text", () => {
	const TEXT = "line one\nline two with trailing spaces   \nline three";
	const copy = (switched: boolean) => {
		const t = new WriteTracker();
		t.observeField(TEXT);
		if (switched) t.noteSwitch();
		t.noteFill(TEXT);
		t.commit("Click Save", [], false);
		t.observeLines(["Successfully saved."]);
		return t;
	};

	it("is not confirmed by a success message alone", () => {
		const t = copy(true);
		expect(t.records[0].confirmed).toBe(false);
		expect(t.unprovenCopies).toHaveLength(1);
		expect(writesReport(t.records, t.unprovenCopies)).toMatch(/Not verified: .*not read back/);
	});

	it("is confirmed by the target read back exactly after the switch and the save", () => {
		const t = copy(true);
		t.observeField(TEXT);
		expect(t.records[0]).toMatchObject({ confirmed: true, evidence: "readback" });
		expect(t.proofComplete).toBe(true);
	});

	it("is not proven by a read that differs by a trailing space, or one made before the save", () => {
		const t = new WriteTracker();
		t.observeField(TEXT);
		t.noteSwitch();
		t.noteFill(TEXT);
		t.observeField(TEXT); // before the save
		t.commit("Click Save", [], false);
		t.observeLines(["Successfully saved."]);
		t.observeField(TEXT.replace("   ", "  "));
		expect(t.proofComplete).toBe(false);
	});

	it("is proven after a reload by a read in the same inputs as the fill, not by one in the source's", () => {
		const t = new WriteTracker();
		t.observeField(TEXT, "oct");
		t.noteSwitch();
		t.noteFill(TEXT, "nov");
		t.commit("Click Save", [], false);
		t.observeLines(["Successfully saved."]);
		t.noteLoad();
		t.noteSwitch(); // October after the reload
		t.observeField(TEXT, "oct");
		expect(t.proofComplete).toBe(false);
		t.noteSwitch(); // November
		t.observeField(TEXT, "nov");
		expect(t.proofComplete).toBe(true);
	});

	it("is not proven by the same inputs without a reload: typing the month changes them too", () => {
		const t = new WriteTracker();
		t.observeField(TEXT, "oct");
		t.noteFill(TEXT, "nov"); // the month typed in, the page not switched
		t.commit("Click Save", [], false);
		t.observeLines(["Successfully saved."]);
		t.noteSwitch();
		t.observeField(TEXT, "nov");
		expect(t.proofComplete).toBe(false);
	});

	it("is not proven when it was typed in the state it was read from", () => {
		const t = copy(false);
		t.observeField(TEXT);
		expect(t.proofComplete).toBe(false);
		expect(writesReport(t.records, t.unprovenCopies)).toMatch(/same page state it was read from/);
	});

	it("is not proven by a read after the page switched again", () => {
		const t = copy(true);
		t.noteSwitch();
		t.observeField(TEXT);
		expect(t.proofComplete).toBe(false);
	});

	it("is not held to this when the text was never read before (a plain write)", () => {
		const t = new WriteTracker();
		t.noteFill(TEXT);
		t.commit("Click Save", [], false);
		t.observeLines(["Successfully saved."]);
		expect(t.records[0]).toMatchObject({ confirmed: true, evidence: "toast" });
	});
});
