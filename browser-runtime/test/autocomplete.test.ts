import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { rig, type Rig } from "./helpers.ts";

// An autocomplete field (role=combobox) opens a listbox while it is typed in and commits a
// suggestion only when the suggestion is clicked: the flight-search case that `fill` alone broke.
describe("autocomplete", () => {
	let r: Rig;
	before(async () => {
		r = await rig();
	});
	after(() => r.close());

	it("fill types with key events and leaves the suggestions open, listed with refs", async () => {
		const snap = await r.goto("/flights");
		const from = r.ref(snap, "combobox", "Flying from");
		const res = await r.act([{ type: "fill", ref: from, text: "Tor" }]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		assert.match(res.results[0].outcome ?? "", /suggestion/);
		const after = await r.snapshot();
		const combo = after.text.split("\n").find((l) => l.includes('combobox "Flying from"'));
		assert.ok(combo, after.text);
		assert.match(combo, /expanded/, "a combobox prints whether its list is open");
		const torino = r.ref(after, "option", "Torino (TRN)");
		assert.ok(after.text.includes(`[${torino}] option "Torino (TRN)"`), after.text);
		r.ref(after, "option", "Toronto (YYZ)");
		const visible = await r.session.withPage((page) =>
			page.evaluate(() => !document.getElementById("from-list")!.hidden)
		);
		assert.equal(visible, true, "the listbox stays open after the fill");
		const value = r.element(after, r.ref(after, "combobox", "Flying from")).value;
		assert.equal(value, "Tor", "the typed text is in the field, not a chosen value");
	});

	it("clicking a suggestion by its ref commits it to the field", async () => {
		const snap = await r.goto("/flights");
		const from = r.ref(snap, "combobox", "Flying from");
		await r.act([{ type: "fill", ref: from, text: "Tor" }]);
		const listed = await r.snapshot();
		const res = await r.act([{ type: "click", ref: r.ref(listed, "option", "Torino (TRN)") }]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		const after = await r.snapshot();
		assert.match(after.text, /combobox "Flying from" value="Torino \(TRN\)"/, after.text);
	});

	it("a combobox is typed into key by key, so a line break or a tab in the text is refused", async () => {
		const snap = await r.goto("/flights");
		const from = r.ref(snap, "combobox", "Flying from");
		for (const text of ["Tor\nino", "Tor\tino"]) {
			const res = await r.act([{ type: "fill", ref: from, text }]);
			assert.equal(res.results[0].ok, false, JSON.stringify(res));
			assert.match(res.results[0].error ?? "", /typed into key by key.*line breaks or tabs/);
		}
		const after = await r.snapshot();
		assert.doesNotMatch(after.text, /combobox "Flying from" value="Tor/, "nothing was typed");
	});

	it("a combobox is not submitted with Enter, even with submit: true", async () => {
		const snap = await r.goto("/flights");
		const from = r.ref(snap, "combobox", "Flying from");
		// A submit is a commit: it needs an approval, which is granted here for exactly this fill.
		const action = { type: "fill" as const, ref: from, text: "Tok", submit: true };
		const res = await r.act([action], [r.grant(snap, action)]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		assert.doesNotMatch(res.results[0].outcome ?? "", /pressed Enter/);
		assert.match(res.results[0].outcome ?? "", /choose a suggestion/);
		const enter = await r.session.withPage((page) =>
			page.evaluate(() => document.getElementById("from")!.dataset.enter ?? "")
		);
		assert.equal(enter, "");
	});

	it("a plain input still fills as before", async () => {
		const snap = await r.goto("/flights");
		const note = r.ref(snap, "textbox", "Plain note");
		const res = await r.act([{ type: "fill", ref: note, text: "hi" }]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		assert.equal(res.results[0].outcome, "typed 2 characters");
		const after = await r.snapshot();
		assert.match(after.text, /textbox "Plain note" value="hi"/);
	});
});
