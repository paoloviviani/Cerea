import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { FILE_CHUNK_BYTES, MAX_INLINE_UPLOAD_BYTES, type BrowserAction } from "../src/contract.ts";
import { rig, type Rig } from "./helpers.ts";

const PDF = Buffer.from("%PDF-1.4\nthe invoice\n%%EOF\n");

/** The action as Cerea sends it: the file resolved, its bytes attached. */
function upload(ref: string, name: string, bytes: Buffer, over: object = {}): BrowserAction {
	return {
		type: "upload",
		ref,
		file: `/mnt/data/${name}`,
		attach: {
			name,
			mime: "application/pdf",
			size: bytes.byteLength,
			sha256: createHash("sha256").update(bytes).digest("hex"),
			base64: bytes.toString("base64"),
			...over,
		},
	};
}

/** The private folders of live runtimes: where a staged upload would be. */
function stagedUploads(): string[] {
	return readdirSync(tmpdir())
		.filter((n) => n.startsWith(`cerea-browser-${process.pid}-`))
		.flatMap((n) => readdirSync(join(tmpdir(), n)).filter((x) => x.startsWith("upload-")));
}

describe("uploads", () => {
	let r: Rig;
	before(async () => {
		r = await rig();
	});
	after(() => r.close());

	it("a chunk, as base64 in one message, fits the link's 8 MiB message", () => {
		assert.ok(Math.ceil((FILE_CHUNK_BYTES * 4) / 3) + 4096 < 8 * 1024 * 1024);
	});

	it("puts a file into a file field with an approval, and the form sends it under its own name", async () => {
		const snap = await r.goto("/upload");
		const field = r.ref(snap, "button", "Invoice");
		const action = upload(field, "invoice.pdf", PDF);
		const res = await r.act([action], [r.grant(snap, action)]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		assert.match(res.results[0].outcome ?? "", /chose invoice\.pdf/);
		const after = await r.snapshot();
		const send = { type: "click" as const, ref: r.ref(after, "button", "Send") };
		const posted = await r.act([send], [r.grant(after, send)]);
		assert.equal(posted.results[0].ok, true, JSON.stringify(posted));
		const got = r.fx.hits.uploads.at(-1)!;
		assert.equal(got.field, "invoice");
		assert.equal(got.filename, "invoice.pdf");
		assert.deepEqual(got.bytes, PDF);
		assert.equal(stagedUploads().length > 0, true, "the copy is still there until the task ends");
		await r.call("end_task", {});
		assert.deepEqual(stagedUploads(), [], "the staged copy is gone when the task ends");
	});

	it("watches for the page's own chooser only while an action runs, so the user's click gets the normal one", async () => {
		const snap = await r.goto("/upload");
		const listeners = () =>
			r.session.withPage(async (page) =>
				(page as unknown as { listenerCount(e: string): number }).listenerCount("filechooser")
			);
		assert.equal(await listeners(), 0, "no listener before any action");
		const action = upload(r.ref(snap, "button", "Invoice"), "invoice.pdf", PDF);
		await r.act([action], [r.grant(snap, action)]);
		assert.equal(await listeners(), 0, "none left after it: the browser's interception is off");
		const click = await r.act([{ type: "scroll", direction: "down" }]);
		assert.equal(click.results[0].ok, true);
		assert.equal(await listeners(), 0);
		await r.call("end_task", {});
	});

	it("never runs without an approval, and an approval for one file does not cover another", async () => {
		const snap = await r.goto("/upload");
		const field = r.ref(snap, "button", "Invoice");
		const posts = r.fx.hits.uploads.length;
		const bare = await r.act([upload(field, "invoice.pdf", PDF)]);
		assert.equal(bare.results[0].refused, "approval_required");
		const other = Buffer.from("something else entirely");
		const forPdf = r.grant(snap, upload(field, "invoice.pdf", PDF));
		const swapped = await r.act([upload(field, "invoice.pdf", other)], [forPdf]);
		assert.equal(swapped.results[0].refused, "approval_mismatch", JSON.stringify(swapped));
		const renamed = await r.act([upload(field, "payroll.pdf", PDF)], [forPdf]);
		assert.equal(renamed.results[0].refused, "approval_mismatch", JSON.stringify(renamed));
		assert.deepEqual(stagedUploads(), [], "nothing was staged for a refused upload");
		assert.equal(r.fx.hits.uploads.length, posts);
	});

	it("refuses bytes that are not the ones named, before the approval is spent", async () => {
		const snap = await r.goto("/upload");
		const field = r.ref(snap, "button", "Invoice");
		const lying = upload(field, "invoice.pdf", PDF, { sha256: "0".repeat(64) });
		const grant = r.grant(snap, lying);
		const res = await r.act([lying], [grant]);
		assert.equal(res.results[0].ok, false);
		assert.match(res.results[0].error ?? "", /does not match the one that was approved/);
		const wrongSize = await r.act([upload(field, "invoice.pdf", PDF, { size: 3 })]);
		assert.match(wrongSize.results[0].error ?? "", /does not match its size/);
		const none = await r.act([{ type: "upload", ref: field, file: "/mnt/data/invoice.pdf" }]);
		assert.match(none.results[0].error ?? "", /No file came/);
		// The grant was not spent by the refusal: the honest action still runs under it.
		const honest = upload(field, "invoice.pdf", PDF);
		const again = await r.act([honest], [r.grant(snap, honest)]);
		assert.equal(again.results[0].ok, true, JSON.stringify(again));
	});

	it("an inline file over what the older form could carry is refused, and one at the limit is not", async () => {
		await r.call("end_task", {});
		const snap = await r.goto("/upload");
		const field = r.ref(snap, "button", "Invoice");
		const big = Buffer.alloc(MAX_INLINE_UPLOAD_BYTES + 1, 1);
		const action = upload(field, "big.bin", big);
		const refused = await r.act([action], [r.grant(snap, action)]);
		assert.equal(refused.results[0].ok, false);
		assert.match(refused.results[0].error ?? "", /larger than 2775000 bytes, the most one inline/);
		assert.deepEqual(stagedUploads(), []);
		// The largest inline file that is allowed goes through.
		const edge = Buffer.alloc(MAX_INLINE_UPLOAD_BYTES, 2);
		const fits = upload(field, "edge.bin", edge);
		const ok = await r.act([fits], [r.grant(snap, fits)]);
		assert.equal(ok.results[0].ok, true, JSON.stringify(ok).slice(0, 300));
	});

	it("answers the page's own chooser (a button that opens it) without showing one", async () => {
		const snap = await r.goto("/upload");
		const button = r.ref(snap, "button", "Attach a document");
		const action = upload(button, "invoice.pdf", PDF);
		const res = await r.act([action], [r.grant(snap, action)]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		const after = await r.snapshot();
		const send = { type: "click" as const, ref: r.ref(after, "button", "Send document") };
		const posted = await r.act([send], [r.grant(after, send)]);
		assert.equal(posted.results[0].ok, true, JSON.stringify(posted));
		const got = r.fx.hits.uploads.at(-1)!;
		assert.equal(got.field, "doc");
		assert.equal(got.filename, "invoice.pdf");
		assert.deepEqual(got.bytes, PDF);
	});

	it("says so when a control that opens no chooser is named", async () => {
		const snap = await r.goto("/upload");
		const action = upload(r.ref(snap, "button", "Send"), "invoice.pdf", PDF);
		const res = await r.act([action], [r.grant(snap, action)]);
		assert.equal(res.results[0].ok, false);
		assert.match(res.results[0].error ?? "", /did not open a file chooser/);
	});

	it("shows a file input in the snapshot as one", async () => {
		const snap = await r.goto("/upload");
		assert.match(snap.text, /Invoice" \(file input: use upload\)/);
	});
});
