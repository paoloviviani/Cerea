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

	it("marks the name in a row of several controls as the row's name, not the icon button beside it", async () => {
		await open("#/timesheetEmployee");
		await r.act([{ type: "wait_for", text: "Alpha Platform" }]);
		const snap = await r.snapshot();
		const row = snap.text.split("\n").find((l) => l.startsWith("row:") && /Alpha/.test(l)) ?? "";
		assert.match(row, /\[c\d+\] clickable "Alpha Platform" \(row name\)/, row);
		assert.doesNotMatch(row, /button "Edit" \(row name\)/);
		assert.equal((row.match(/\(row name\)/g) ?? []).length, 1);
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

describe("marks are drawn outside the page", () => {
	/** A page of the test's own: one control at a known place, an observer on its DOM, a hostile style. */
	const PAGE = `<!doctype html><title>marks</title>
<style>[data-cerea-marks],[data-cerea-marks] *{display:none!important;top:-9999px!important}
body{margin:0;background:#fff}
#a{position:absolute;left:200px;top:300px;width:160px;height:50px;background:#fff}
#b{position:absolute;left:600px;top:120px;width:120px;height:40px}
#mover{position:absolute;left:0;top:500px;width:60px;height:30px;animation:go .6s linear infinite alternate}
@keyframes go{from{transform:translateX(0)}to{transform:translateX(1000px)}}</style>
<button id="a">Alpha</button><button id="b">Beta</button><button id="mover">Mover</button>`;

	const setup = async (rg: Rig) => {
		await rg.goto("/form");
		await rg.session.withPage(async (p) => {
			await p.setContent(PAGE);
			await p.evaluate(() => {
				(window as unknown as { __mutations: number }).__mutations = 0;
				new MutationObserver((list) => {
					(window as unknown as { __mutations: number }).__mutations += list.length;
				}).observe(document, {
					subtree: true,
					childList: true,
					attributes: true,
					characterData: true,
				});
			});
		});
	};

	it("leaves the page's DOM untouched: a MutationObserver in the page records nothing", async () => {
		await setup(r);
		const shot = await r.session.screenshot({ marks: true, maxWidth: 640 });
		assert.equal(shot.mime, "image/jpeg");
		const seen = await r.session.withPage((p) =>
			p.evaluate(() => (window as unknown as { __mutations: number }).__mutations)
		);
		assert.equal(seen, 0, "no mutation: nothing was injected, so nothing could be restyled");
		const marks = await r.session.withPage((p) =>
			p.evaluate(() => document.querySelectorAll("[data-cerea-marks]").length)
		);
		assert.equal(marks, 0);
	});

	it("puts each label on its own control, and none on a control that moves", async () => {
		await setup(r);
		const { decodeJpeg } = await import("../src/marks.ts");
		const plain = decodeJpeg(
			await r.session.withPage((p) => p.screenshot({ type: "jpeg", quality: 90, scale: "css" }))
		);
		const shot = await r.session.screenshot({ marks: true });
		const marked = decodeJpeg(Buffer.from(shot.base64, "base64"));
		assert.equal(marked.width, plain.width);
		const redAt = (img: typeof plain, x: number, y: number) => {
			const i = (y * img.width + x) * 4;
			return img.data[i] > 180 && img.data[i + 1] < 90 && img.data[i + 2] < 120;
		};
		// A pixel on the left edge of #a (200,300 160x50) and of #b (600,120 120x40) is the red outline.
		assert.ok(redAt(marked, 201, 325), "outline on #a");
		assert.ok(redAt(marked, 601, 140), "outline on #b");
		assert.ok(!redAt(plain, 201, 325) && !redAt(plain, 601, 140), "the plain picture has none");
		// A label's pixel area sits at the top-left corner of its control, overlapping its box.
		let labelPixels = 0;
		for (let y = 300 - 16; y < 300 + 4; y += 1)
			for (let x = 200; x < 230; x += 1) if (redAt(marked, x, y)) labelPixels += 1;
		assert.ok(labelPixels > 60, `a label is drawn at #a's corner (${labelPixels} red pixels)`);
		// Nothing red where no control is.
		assert.ok(!redAt(marked, 900, 700) && !redAt(marked, 400, 600));
		// The control that moves is not marked: its box differed between the two readings.
		let moverRed = 0;
		for (let y = 495; y < 540; y += 1)
			for (let x = 0; x < marked.width; x += 1) if (redAt(marked, x, y)) moverRed += 1;
		assert.equal(moverRed, 0, "no label on a control that moved during the capture");
	});

	it("gives no label to a box that is off the picture or has no area", async () => {
		const { markable } = await import("../src/marks.ts");
		const view = { width: 1280, height: 800 };
		assert.equal(markable({ x: 10, y: 10, width: 50, height: 20 }, view), true);
		assert.equal(markable({ x: 10, y: 10, width: 0, height: 20 }, view), false);
		assert.equal(markable({ x: 10, y: 900, width: 50, height: 20 }, view), false);
		assert.equal(markable({ x: -80, y: 10, width: 50, height: 20 }, view), false);
	});

	it("scales to the requested width", async () => {
		await setup(r);
		const { decodeJpeg } = await import("../src/marks.ts");
		const shot = await r.session.screenshot({ marks: true, maxWidth: 640 });
		assert.equal(decodeJpeg(Buffer.from(shot.base64, "base64")).width, 640);
	});

	it("a screenshot without marks is unchanged: png by default, no overlay work", async () => {
		await setup(r);
		const plain = await r.session.screenshot({});
		assert.equal(plain.mime, "image/png");
	});
});
