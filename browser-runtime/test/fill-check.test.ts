import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fillOutcome } from "../src/session.ts";
import { rig, type Rig } from "./helpers.ts";

// Every fill is read back: a field that drops or reformats what was typed says so in the outcome.
describe("fillOutcome", () => {
	it("is committed when the field shows the intended text, whatever the case and spacing", () => {
		assert.equal(fillOutcome("Tokyo", "Tokyo"), "committed");
		assert.equal(fillOutcome("  tokyo  ", "Tokyo"), "committed");
		assert.equal(
			fillOutcome("Tokyo", "Tokyo   Narita"),
			"committed",
			"the value contains the text"
		);
	});

	it("is committed for a mask that keeps the digits (the value keeps the intended characters)", () => {
		assert.equal(fillOutcome("39333 1234567", "+39 333 1234567"), "committed");
		assert.equal(fillOutcome("393331234567", "+39 333 1234567"), "committed");
		assert.equal(fillOutcome("30/11/2026", "30-11-2026"), "committed");
	});

	it("is changed when the field keeps only part of the text (characters lost)", () => {
		assert.equal(fillOutcome("Tokyo", "Toky"), "changed");
		assert.equal(fillOutcome("Tokyo", "Tok"), "changed");
		assert.equal(fillOutcome("ABCD-1234-EFGH", "ABCD-123"), "changed");
	});

	it("is committed when the field shows a longer value that contains the text as whole words", () => {
		assert.equal(fillOutcome("Torino", "Torino (TRN)"), "committed");
	});

	it("is changed when a short value appears inside a longer number or word", () => {
		assert.equal(fillOutcome("2", "12"), "changed");
		assert.equal(fillOutcome("10", "1000"), "changed");
		assert.equal(fillOutcome("Roma", "Romania"), "changed");
	});

	it("is committed when a later occurrence stands at word boundaries", () => {
		assert.equal(fillOutcome("Roma", "Romania Roma"), "committed");
	});

	it("is changed when the field reformats the text", () => {
		assert.equal(fillOutcome("2026-11-30", "30/11/2026"), "changed");
	});

	it("is dropped when the field is empty after typing", () => {
		assert.equal(fillOutcome("hello", ""), "dropped");
		assert.equal(fillOutcome("hello", "   "), "dropped");
	});

	it("is dropped when the field still shows its old value", () => {
		assert.equal(fillOutcome("hello", "old value", "old value"), "dropped");
	});

	it("is changed when the field shows something unrelated", () => {
		assert.equal(fillOutcome("hello", "goodbye"), "changed");
	});

	it("is committed for an empty intended text on an empty field", () => {
		assert.equal(fillOutcome("", ""), "committed");
	});
});

describe("fill outcome", () => {
	let r: Rig;
	before(async () => {
		r = await rig();
	});
	after(() => r.close());

	const outcomeOf = async (path: string, name: string, text: string, role = "textbox") => {
		const snap = await r.goto(path);
		const res = await r.act([{ type: "fill", ref: r.ref(snap, role, name), text }]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		return res.results[0].outcome ?? "";
	};

	it("(a) a plain fill into a field that drops the text says it did not accept it", async () => {
		const outcome = await outcomeOf("/drop", "Drop field", "Lisbon");
		assert.match(outcome, /^⚠ the field did not accept the text/, outcome);
		assert.match(outcome, /the field is empty after typing/, outcome);
	});

	it("(b) a field that reformats the text shows what it now holds", async () => {
		const outcome = await outcomeOf("/mask", "Departure date", "2026-11-30");
		assert.match(outcome, /^⚠ the field now shows "30\/11\/2026"/, outcome);
		assert.match(outcome, /check that it is what you meant/, outcome);
	});

	it("(c) a normal field reports no warning", async () => {
		const outcome = await outcomeOf("/form", "Full name", "Ada L");
		assert.equal(outcome, "typed 5 characters");
	});

	it("(d) a password field never echoes its value", async () => {
		const secret = "s3cret-XYZ-42";
		const kept = await outcomeOf("/secret", "Vault word", secret);
		assert.equal(kept, `typed ${secret.length} characters`);
		assert.doesNotMatch(kept, /s3cret|XYZ|42/);
		const cut = await outcomeOf("/secret", "Short pin", secret);
		assert.match(cut, /^⚠ the field now shows a different value/, cut);
		assert.doesNotMatch(cut, /s3cret|XYZ|42/);
	});

	it("(f) a click that moves focus elsewhere types nothing and says so", async () => {
		const snap = await r.goto("/handoff");
		const res = await r.act([
			{ type: "fill", ref: r.ref(snap, "combobox", "Pick city"), text: "Tokyo" },
		]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		const outcome = res.results[0].outcome ?? "";
		assert.match(outcome, /^⚠ focus moved to another element after the click/, outcome);
		assert.match(outcome, /nothing was typed/, outcome);
		assert.match(outcome, /Click the field and fill it again/, outcome);
		const other = await r.session.withPage((page) =>
			page.evaluate(() => (document.getElementById("other") as HTMLInputElement).value)
		);
		assert.equal(other, "", "the other field stays unchanged");
	});

	it("(g) a password combobox's chosen option is not echoed", async () => {
		await r.goto("/vaultlist");
		const listed = await r.snapshot();
		const res = await r.act([{ type: "click", ref: r.ref(listed, "option", "hunter2-XYZ-42") }]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		const outcome = res.results[0].outcome ?? "";
		assert.equal(outcome, "clicked; an option was chosen (password field: its value is not shown)");
		assert.doesNotMatch(outcome, /hunter2|XYZ|42/);
	});

	it("(e) clicking an option reports the combobox's new value", async () => {
		const snap = await r.goto("/flights");
		await r.act([{ type: "fill", ref: r.ref(snap, "combobox", "Flying from"), text: "Tor" }]);
		const listed = await r.snapshot();
		const res = await r.act([{ type: "click", ref: r.ref(listed, "option", "Torino (TRN)") }]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		assert.match(res.results[0].outcome ?? "", /the field now shows "Torino \(TRN\)"/);
	});
});
