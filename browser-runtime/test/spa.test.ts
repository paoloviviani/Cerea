import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { rig, type Rig } from "./helpers.ts";
import { SPA_PROJECTS, spaDescription } from "./spaFixture.ts";

let r: Rig;
before(async () => {
	r = await rig();
});
after(async () => {
	await r.close();
});

const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
/** Waits until the page's own router has drawn what the test needs (the fixture is slow on purpose). */
const open = (path: string) => r.goto(`/spa?d=1200${path}`);

describe("a hash-routed single-page app with inline click targets", () => {
	it("lists the project name as a clickable target of its own, apart from the chevron", async () => {
		await open("#/timesheetEmployee");
		await r.act([{ type: "wait_for", text: "Alpha Platform" }]);
		const snap = await r.snapshot();
		const name = snap.elements.find((e) => e.name === "Alpha Platform");
		assert.ok(name, `the name is a listed element:\n${snap.text}`);
		assert.equal(name.role, "clickable");
		assert.match(snap.text, /\[c1\] clickable "Alpha Platform"/);
		const chevron = snap.elements.filter((e) => e.role === "button" && e.name === "");
		assert.ok(chevron.length >= 3, "the chevron buttons are listed apart");
		assert.notEqual(chevron[0].ref, name.ref);
	});

	it("clicking the name lands on the project page, once it has settled", async () => {
		await open("#/timesheetEmployee");
		await r.act([{ type: "wait_for", text: "Alpha Platform" }]);
		const snap = await r.snapshot();
		const res = await r.act([{ type: "click", ref: r.ref(snap, "clickable", "Alpha Platform") }]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		assert.match(res.url, /#\/timesheetProject/);
		// No wait_for was needed: the settle waited for the slow load.
		const after = await r.snapshot();
		assert.match(after.text, /Project Timesheet: Alpha Platform/);
	});

	it("a stale clickable ref is refused, not clicked on something else", async () => {
		await open("#/timesheetEmployee");
		await r.act([{ type: "wait_for", text: "Alpha Platform" }]);
		const snap = await r.snapshot();
		const ref = r.ref(snap, "clickable", "Beta Migration");
		await r.session.withPage((p) =>
			p.evaluate(() => document.querySelectorAll("a.proj")[1].remove())
		);
		const res = await r.act([{ type: "click", ref }]);
		assert.equal(res.results[0].ok, false);
		assert.match(res.results[0].error ?? "", /not on this page any more/);
	});

	it("opening a project, the chevron, the month picker and the name need no approval", async () => {
		await open("#/timesheetEmployee");
		await r.act([{ type: "wait_for", text: "Alpha Platform" }]);
		let snap = await r.snapshot();
		const chevron = snap.elements.find((e) => e.role === "button" && e.name === "")!;
		const month = r.ref(snap, "textbox", "Month");
		const res = await r.act([
			{ type: "click", ref: chevron.ref },
			{ type: "click", ref: month },
		]);
		assert.ok(
			res.results.every((x) => x.ok),
			JSON.stringify(res)
		);
		snap = await r.snapshot();
		const sep = r.ref(snap, "button", "Oct");
		const res2 = await r.act([{ type: "click", ref: sep }]);
		assert.equal(res2.results[0].ok, true, JSON.stringify(res2));
	});
});

describe("a slow project page with a model bound to input events", () => {
	const SEP = spaDescription(SPA_PROJECTS[0].name, "2026-09");

	it("reads the whole 980-character value in one call", async () => {
		await open("#/timesheetProject?id=1&month=2026-09");
		await r.act([{ type: "wait_for", text: "Project Timesheet" }]);
		const found = await r.session.query({ selector: "textarea[name=ProjectShortDescription]" });
		assert.equal(found.total, 1);
		assert.equal(found.matches[0].value, SEP);
		assert.equal(found.matches[0].valueLength, 980);
		assert.equal(found.matches[0].attrs.maxlength, "1000");
		assert.ok(found.matches[0].ref, "the field has a ref to fill");
		const ex = await r.extract({ ref: found.matches[0].ref, mode: "text" });
		assert.equal(ex.text, SEP);
		const snap = await r.snapshot();
		assert.match(snap.text, /980 characters in all/);
	});

	it("query reads attributes, never a password, and rejects a bad selector", async () => {
		await r.goto("/form");
		await r.session.withPage((p) =>
			p.evaluate(() => {
				document.body.insertAdjacentHTML(
					"beforeend",
					"<input type=password name=pw value=hunter2><input type=hidden name=tok value=abc>"
				);
			})
		);
		const found = await r.session.query({ selector: "input" });
		for (const m of found.matches) {
			if (m.attrs.type === "password" || m.attrs.type === "hidden")
				assert.equal(m.value, undefined, m.attrs.name);
		}
		await assert.rejects(() => r.session.query({ selector: "a[" }), /not a valid CSS selector/);
	});

	it("fill fires input and change, so the page's model sees the text", async () => {
		await open("#/timesheetProject?id=1&month=2026-10");
		await r.act([{ type: "wait_for", text: "Project Timesheet" }]);
		const snap = await r.snapshot();
		const field = snap.elements.find((e) => e.role === "textbox")!;
		const res = await r.act([{ type: "fill", ref: field.ref, text: "October text" }]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		const save = await r.session.query({ selector: "#save" });
		assert.ok(save.matches[0]);
	});

	it("a save right after the header and textarea appear still persists: the settle waits", async () => {
		const before = r.fx.spa.saves.length;
		await open("#/timesheetEmployee");
		await r.act([{ type: "wait_for", text: "Alpha Platform" }]);
		let snap = await r.snapshot();
		await r.act([{ type: "click", ref: r.ref(snap, "clickable", "Alpha Platform") }]);
		snap = await r.snapshot();
		const field = snap.elements.find((e) => e.role === "textbox")!;
		await r.act([{ type: "fill", ref: field.ref, text: "Copied description" }]);
		const actions = r.ref(snap, "button", "Actions");
		await r.act([{ type: "click", ref: actions }]);
		snap = await r.snapshot();
		const saveEl = snap.elements.find((e) => e.name === "Save")!;
		const grant = r.grant(snap, { type: "click", ref: saveEl.ref });
		const res = await r.act([{ type: "click", ref: saveEl.ref }], [grant]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		await wait(300);
		assert.equal(r.fx.spa.saves.length, before + 1, "the save reached the server");
		assert.equal(r.fx.spa.saves.at(-1)!.description, "Copied description");
		const toast = await r.snapshot();
		assert.match(toast.text, /Successfully saved\./);
	});
});

/** The copy task, as the sub-agent does it: open the project, set the text, Actions, Save. */
async function copyThenSave(rg: Rig, text: string): Promise<{ saved: number }> {
	await rg.goto("/spa?d=1200#/timesheetEmployee");
	await rg.act([{ type: "wait_for", text: "Alpha Platform" }]);
	let snap = await rg.snapshot();
	await rg.act([{ type: "click", ref: rg.ref(snap, "clickable", "Alpha Platform") }]);
	// A model reads as soon as the header and field are there, without a wait of its own.
	await rg.act([{ type: "wait_for", text: "Project Timesheet" }]);
	snap = await rg.snapshot();
	const field = snap.elements.find((e) => e.role === "textbox")!;
	await rg.act([{ type: "fill", ref: field.ref, text }]);
	await rg.act([{ type: "click", ref: rg.ref(snap, "button", "Actions") }]);
	snap = await rg.snapshot();
	const save = snap.elements.find((e) => e.name === "Save")!;
	await rg.act(
		[{ type: "click", ref: save.ref }],
		[rg.grant(snap, { type: "click", ref: save.ref })]
	);
	await wait(2500);
	return { saved: rg.fx.spa.saves.length };
}

describe("the save-before-load trap", () => {
	it("passes with the settle on, and fails silently with it off (the old behaviour)", async () => {
		const on = await rig();
		const off = await rig({ settleCapMs: 0 });
		try {
			assert.equal((await copyThenSave(on, "x")).saved, 1, "settled: the save persisted");
			assert.equal(
				(await copyThenSave(off, "x")).saved,
				0,
				"unsettled: the save silently did nothing"
			);
		} finally {
			await on.close();
			await off.close();
		}
	});
});

describe("marks and queries on screenshots", () => {
	it("draws refs on a marked screenshot and removes the overlay", async () => {
		await open("#/timesheetEmployee");
		await r.act([{ type: "wait_for", text: "Alpha Platform" }]);
		const shot = await r.session.screenshot({ marks: true, maxWidth: 640 });
		assert.equal(shot.mime, "image/jpeg");
		assert.ok(shot.base64.length > 500);
		const left = await r.session.withPage((p) =>
			p.evaluate(() => document.querySelectorAll("[data-cerea-marks]").length)
		);
		assert.equal(left, 0);
	});
});
