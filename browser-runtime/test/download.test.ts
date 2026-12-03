import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { rig, type Rig } from "./helpers.ts";

describe("downloads", () => {
	let r: Rig;
	before(async () => {
		r = await rig();
	});
	after(() => r.close());

	it("refuses a download link without an approval, and captures it with one", async () => {
		const snap = await r.goto("/downloads");
		const click = { type: "click" as const, ref: r.ref(snap, "link", "Report (CSV)") };
		const refused = await r.act([click]);
		assert.equal(refused.results[0].refused, "approval_required");
		assert.deepEqual((await r.download()).files, []);
		const grant = r.grant(snap, click);
		const res = await r.act([click], [grant]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		assert.deepEqual(res.downloads, [
			{ name: "report.csv", mime: "text/csv", actionIndex: 0, grantId: grant.id },
		]);
		const got = await r.download();
		assert.equal(got.files.length, 1);
		assert.equal(got.files[0].name, "report.csv");
		assert.equal(got.files[0].mime, "text/csv");
		assert.equal(got.files[0].size, 8);
		assert.equal(got.files[0].base64, undefined, "no bytes inside the result");
		assert.equal((await r.pull(got.files[0])).toString(), "a,b\n1,2\n");
		assert.equal(res.url, snap.url, "the page stays where it was");
		assert.deepEqual((await r.download()).files, [], "taking the files clears them");
	});

	it("captures an attachment served for a file-type link", async () => {
		const snap = await r.goto("/downloads");
		const click = { type: "click" as const, ref: r.ref(snap, "link", "Plain file link") };
		const res = await r.act([click], [r.grant(snap, click)]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		const got = await r.download();
		assert.equal(got.files[0].name, "data.bin");
		assert.deepEqual([...(await r.pull(got.files[0]))], [0, 1, 2, 3, 4, 5]);
	});

	it("captures a file made by the page itself", async () => {
		const snap = await r.goto("/downloads");
		const res = await r.act([{ type: "click", ref: r.ref(snap, "button", "Export now") }]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		// A file a script made is not an approved download: it is held back unless asked for.
		assert.deepEqual((await r.download()).files, []);
		const got = (await r.call("download", { all: true })).structuredContent as {
			files: Array<{
				name: string;
				id: string;
				size: number;
				sha256: string;
				actionIndex?: number;
			}>;
		};
		assert.equal(got.files[0].actionIndex, undefined);
		assert.equal(got.files[0].name, "blob.csv");
		assert.equal((await r.pull(got.files[0] as never)).toString(), "hello,world\n");
	});

	it("starting a download by navigating to it is a download, not an error", async () => {
		await r.goto("/downloads");
		const res = await r.act([{ type: "navigate", url: "/files/report.csv" }]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		assert.equal((await r.download()).files[0].name, "report.csv");
	});

	it("keeps a file named by the page inside the download folder, whatever the name", async () => {
		await r.goto("/downloads");
		const evil = await r.act([{ type: "navigate", url: "/files/evil" }]);
		assert.equal(evil.results[0].ok, true, JSON.stringify(evil));
		const long = await r.act([{ type: "navigate", url: "/files/evil?long=1" }]);
		assert.equal(long.results[0].ok, true, JSON.stringify(long));
		const got = (await r.call("download", { all: true })).structuredContent as {
			files: Array<{ name: string; id: string; size: number; sha256: string; skipped?: string }>;
		};
		assert.equal(got.files.length, 2);
		assert.ok(
			/evil\.sh$/.test(got.files[0].name) && !/[\\/]/.test(got.files[0].name),
			`a path in the name is not a path: ${got.files[0].name}`
		);
		assert.ok(
			got.files[1].name.length <= 255,
			`${got.files[1].name.length} ${got.files[1].name.slice(-20)}`
		);
		for (const f of got.files) {
			assert.equal(f.skipped, undefined, JSON.stringify(f));
			assert.equal((await r.pull(f as never)).toString(), "echo hi\n");
		}
		assert.ok(!existsSync("/tmp/evil.sh"), "nothing was written outside the download folder");
	});
});
