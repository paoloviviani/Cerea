import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { rig, type Rig } from "./helpers.ts";
import { copyText } from "./copyFixture.ts";
import { platformKey } from "../src/keys.ts";

let r: Rig;
before(async () => {
	r = await rig();
});
after(async () => {
	await r.close();
});

const field = (snap: Awaited<ReturnType<Rig["snapshot"]>>) =>
	snap.elements.find((e) => e.role === "textbox" && /Max \d+ characters/.test(e.name))!;
const month = (snap: Awaited<ReturnType<Rig["snapshot"]>>) =>
	snap.elements.find((e) => e.role === "textbox" && /-2026$/.test(e.value ?? ""))!;

describe("copying a long field from one month to another, without the clipboard", () => {
	for (const len of [1000, 5000, 10000]) {
		it(`reads all ${len} characters exactly (tabs, blank lines, non-ASCII) and fills them back`, async () => {
			let snap = await r.goto(`/copy?len=${len}&max=${len + 1000}`);
			const want = copyText(len);
			const read = await r.extract({ ref: field(snap).ref });
			assert.equal(read.text, want, "extract returns the field's value as it is");
			// The month switches by choosing it; the form is redrawn, so every ref is new.
			await r.act([{ type: "click", ref: month(snap).ref }]);
			snap = await r.snapshot();
			await r.act([{ type: "click", ref: r.ref(snap, "button", "Nov") }]);
			snap = await r.snapshot();
			assert.equal(month(snap).value, "November-2026");
			const res = await r.act([{ type: "fill", ref: field(snap).ref, text: read.text! }]);
			assert.equal(res.results[0].ok, true, JSON.stringify(res));
			assert.doesNotMatch(res.results[0].outcome ?? "", /⚠/);
			const back = await r.extract({ ref: field(await r.snapshot()).ref });
			assert.equal(back.text, want, "the target reads back exactly what the source held");
		});
	}

	it("a fill of 10001 characters is refused with the limit as the reason", async () => {
		const snap = await r.goto(`/copy?len=1000&max=20000`);
		const res = await r.call("act", {
			actions: [{ type: "fill", ref: field(snap).ref, text: "x".repeat(10_001) }],
		});
		assert.equal(res.isError, true);
		const first = res.content[0]!;
		assert.match(first.type === "text" ? first.text : "", /at most 10000 character/i);
	});

	it("a snapshot says how long a field is and where to read all of it", async () => {
		const snap = await r.goto(`/copy?len=5000&max=6000`);
		assert.match(snap.text, /5000 characters in all; extract with this ref reads the whole value/);
	});
});

describe("clipboard shortcuts", () => {
	it("copy, cut and paste are refused with a plain reason, in every spelling", async () => {
		const snap = await r.goto(`/copy?len=1000`);
		const ref = field(snap).ref;
		for (const key of [
			"Control+c",
			"Meta+c",
			"ControlOrMeta+v",
			"Control+x",
			"Shift+Insert",
			"Control+Insert",
		]) {
			const res = await r.act([{ type: "press", key, ref }]);
			assert.equal(res.results[0].ok, false, key);
			assert.match(res.results[0].error ?? "", /Copy, cut and paste are not available/, key);
		}
	});

	it("select all selects the whole field", async () => {
		const snap = await r.goto(`/copy?len=1000`);
		await r.act([
			{ type: "click", ref: field(snap).ref },
			{ type: "press", key: "Control+a" },
		]);
		const sel = await r.session.withPage((p) =>
			p.evaluate(() => {
				const t = document.querySelector("textarea")!;
				return [t.selectionStart, t.selectionEnd];
			})
		);
		assert.deepEqual(sel, [0, 1000]);
	});

	it("the edit shortcuts go out as ControlOrMeta, so they work on a Mac", () => {
		assert.equal(platformKey("Control+a"), "ControlOrMeta+a");
		assert.equal(platformKey("Meta+a"), "ControlOrMeta+a");
		assert.equal(platformKey("Cmd+Shift+z"), "Shift+ControlOrMeta+z");
		assert.equal(platformKey("Control+Enter"), "Control+Enter");
		assert.equal(platformKey("Enter"), "Enter");
		assert.equal(platformKey("Control+Alt+a"), "Alt+ControlOrMeta+a");
	});
});

describe("a month picker that does not take typing", () => {
	it("a read-only field says so at once instead of timing out", async () => {
		const snap = await r.goto(`/copy?len=1000`);
		const res = await r.act([{ type: "fill", ref: month(snap).ref, text: "Nov" }]);
		assert.equal(res.results[0].ok, false);
		assert.match(res.results[0].error ?? "", /read-only: it cannot be typed into.*picker/);
	});

	it("typing the month it already shows is said to change nothing", async () => {
		const snap = await r.goto(`/copy?len=1000&picker=text`);
		const res = await r.act([{ type: "fill", ref: month(snap).ref, text: "October-2026" }]);
		assert.match(
			res.results[0].outcome ?? res.results[0].error ?? JSON.stringify(res),
			/already showed exactly this text/
		);
	});
});

describe("a dropdown toggle that is a link in markup only", () => {
	it("an anchor with href=javascript: is clicked like a button", async () => {
		const snap = await r.goto(`/copy?len=1000&actions=js`);
		const actions = snap.elements.find((e) => /^Actions/.test(e.name))!;
		assert.ok(actions, snap.text);
		const res = await r.act([{ type: "click", ref: actions.ref }]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		const visible = await r.session.withPage((p) => p.locator("#actionsMenu").isVisible());
		assert.equal(visible, true);
	});
});
