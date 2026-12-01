/**
 * Files up to the operator's limit cross the link in chunks (ADR 0133): a download is listed by id,
 * name, size and sha256 and pulled with `file_read`; an upload is staged with `file_write` and the
 * approved `upload` action names it. Nothing big travels inside a tool result.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { bytesOf } from "../src/budget.ts";
import { DEFAULT_MAX_FILE_BYTES, FILE_CHUNK_BYTES, type BrowserAction } from "../src/contract.ts";
import { isLoopbackEndpoint } from "../src/session.ts";
import { sizedChunk } from "./fixtures.ts";
import { rig, type Rig } from "./helpers.ts";

const MIB = 1024 * 1024;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const sized = (mb: number) => Buffer.concat(Array.from({ length: mb }, (_, i) => sizedChunk(i)));

/** Every file in the private folders of this process's runtimes (downloads, staged uploads). */
function filesOnDisk(): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else out.push(path);
		}
	};
	for (const n of readdirSync(tmpdir())) {
		if (n.startsWith(`cerea-browser-${process.pid}-`)) walk(join(tmpdir(), n));
	}
	return out;
}

async function waitFor(check: () => boolean, ms = 8_000): Promise<void> {
	const end = Date.now() + ms;
	while (!check() && Date.now() < end) await new Promise((ok) => setTimeout(ok, 50));
	assert.ok(check(), "timed out");
}

describe("big files, in chunks", () => {
	let r: Rig;
	before(async () => {
		r = await rig();
	});
	after(() => r.close());

	const download = async (name: string) => {
		const snap = await r.goto("/downloads3");
		const click = { type: "click" as const, ref: r.ref(snap, "link", name) };
		const res = await r.act([click], [r.grant(snap, click)]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		return r.download();
	};

	it("a 60 MB download is listed by id and sha256 and pulled whole in chunks, then deleted", async () => {
		r.session.setFileLimit(DEFAULT_MAX_FILE_BYTES);
		const listed = await download("Sixty megabytes");
		assert.equal(listed.files.length, 1);
		const f = listed.files[0];
		assert.equal(f.size, 60 * MIB);
		assert.equal(f.base64, undefined, "no bytes in the result");
		assert.ok(bytesOf(listed) < 2_000, `the result is metadata only (${bytesOf(listed)} bytes)`);
		const expected = sized(60);
		assert.equal(f.sha256, sha(expected));
		assert.equal(filesOnDisk().length, 1, "held in the private folder");
		const got = await r.pull(f);
		assert.equal(got.length, 60 * MIB);
		assert.ok(got.equals(expected), "byte for byte");
		assert.deepEqual(filesOnDisk(), [], "read to the end: deleted");
		const again = await r.call("file_read", { id: f.id, offset: 0, length: 10 });
		assert.equal(again.isError, true, "a file is read once");
	});

	it("refuses a chunk past the end, an id it never gave and a chunk over the chunk size", async () => {
		const listed = await download("Sixty megabytes");
		const f = listed.files[0];
		const past = await r.call("file_read", { id: f.id, offset: f.size + 1, length: 10 });
		assert.equal(past.isError, true);
		const nobody = await r.call("file_read", { id: "0".repeat(32), offset: 0, length: 10 });
		assert.equal(nobody.isError, true);
		const huge = await r.call("file_read", { id: f.id, offset: 0, length: FILE_CHUNK_BYTES + 1 });
		assert.equal(huge.isError, true);
		await r.call("end_task", {});
		assert.deepEqual(filesOnDisk(), [], "the task ended: the unread file is gone");
	});

	it("a file over the limit is not kept: the user is told how big and what the limit is", async () => {
		r.session.setFileLimit(DEFAULT_MAX_FILE_BYTES);
		const listed = await download("Over the limit");
		const f = listed.files[0];
		assert.equal(f.id, undefined);
		assert.match(f.skipped ?? "", /MB is over this deployment's 100 MB limit/);
		// What was fetched before the cut is deleted (the browser removes its own partial file a moment later).
		await waitFor(() => filesOnDisk().length === 0);
	});

	it("a page that serves an endless download is aborted at the cap and nothing is kept", async () => {
		r.session.setFileLimit(8 * MIB);
		try {
			const listed = await download("Endless");
			const f = listed.files[0];
			assert.equal(f.id, undefined);
			assert.match(f.skipped ?? "", /MB is over this deployment's 8 MB limit/);
			await waitFor(() => r.fx.hits.endlessClosed === true);
			// The browser may take in what arrives before the cancel lands (on loopback, with no network
			// to slow it, that is hundreds of MiB a second); what matters is that it stops, and that
			// every byte of it is deleted.
			assert.ok(
				(r.fx.hits.endlessSent ?? 0) < 600,
				`the transfer stopped (${r.fx.hits.endlessSent} MiB sent)`
			);
			await waitFor(() => filesOnDisk().length === 0);
		} finally {
			r.session.setFileLimit(DEFAULT_MAX_FILE_BYTES);
		}
	});

	it("a 60 MB upload is staged in chunks, approved, and the form's server gets it byte for byte", async () => {
		await r.call("end_task", {});
		const bytes = sized(60);
		const attach = await r.push("big.bin", bytes);
		assert.equal(attach.size, 60 * MIB);
		const snap = await r.goto("/upload");
		const action: BrowserAction = {
			type: "upload",
			ref: r.ref(snap, "button", "Invoice"),
			file: "/mnt/data/big.bin",
			attach,
		};
		const res = await r.act([action], [r.grant(snap, action)]);
		assert.equal(res.results[0].ok, true, JSON.stringify(res));
		const after = await r.snapshot();
		const send = { type: "click" as const, ref: r.ref(after, "button", "Send") };
		const posted = await r.act([send], [r.grant(after, send)]);
		assert.equal(posted.results[0].ok, true, JSON.stringify(posted));
		const got = r.fx.hits.uploads.at(-1)!;
		assert.equal(got.filename, "big.bin");
		assert.equal(got.bytes.length, 60 * MIB);
		assert.equal(sha(got.bytes), sha(bytes), "byte for byte");
		await r.call("end_task", {});
		assert.deepEqual(filesOnDisk(), [], "the staged copy is gone with the task");
	});

	it("a wrong sha256 on the last chunk deletes what was staged and nothing can be uploaded", async () => {
		const bytes = Buffer.alloc(FILE_CHUNK_BYTES + 5, 4);
		await assert.rejects(
			r.push("lie.bin", bytes, { sha256: "0".repeat(64) }),
			/does not match its sha256/
		);
		assert.deepEqual(filesOnDisk(), []);
	});

	it("refuses chunks out of order, a size that grows and a second start, and cleans up", async () => {
		const id = "a".repeat(32);
		const base = { id, name: "x.bin", size: 100, sha256: sha(Buffer.alloc(100, 1)) };
		const first = await r.call("file_write", {
			...base,
			offset: 0,
			data: Buffer.alloc(40, 1).toString("base64"),
		});
		assert.notEqual(first.isError, true);
		const skip = await r.call("file_write", {
			...base,
			offset: 50,
			data: Buffer.alloc(10, 1).toString("base64"),
		});
		assert.equal(skip.isError, true, "a gap is refused");
		assert.deepEqual(filesOnDisk(), [], "a refusal deletes the staged file");
		const long = await r.call("file_write", {
			...base,
			offset: 0,
			data: Buffer.alloc(101, 1).toString("base64"),
		});
		assert.equal(long.isError, true, "more than the size says");
		assert.deepEqual(filesOnDisk(), []);
		const notBase64 = await r.call("file_write", { ...base, offset: 0, data: "not base64!!" });
		assert.equal(notBase64.isError, true);
	});

	it("a transfer that stops half way leaves nothing once the task ends", async () => {
		const bytes = Buffer.alloc(100, 2);
		const res = await r.call("file_write", {
			id: "b".repeat(32),
			name: "half.bin",
			size: 100,
			sha256: sha(bytes),
			offset: 0,
			data: bytes.subarray(0, 60).toString("base64"),
		});
		assert.notEqual(res.isError, true);
		assert.equal(filesOnDisk().length, 1);
		await r.call("end_task", {});
		assert.deepEqual(filesOnDisk(), []);
	});

	it("the limit is enforced in the runtime: limit + 1 is refused, the limit itself is staged", async () => {
		r.session.setFileLimit(MIB);
		const ok = await r.push("edge.bin", Buffer.alloc(MIB, 3));
		assert.equal(ok.size, MIB);
		await r.call("end_task", {});
		const over = Buffer.alloc(MIB + 1, 3);
		await assert.rejects(
			r.push("over.bin", over),
			/not staged: 1 MB is over this deployment's 1 MB limit|over this deployment's 1 MB limit/
		);
		assert.deepEqual(filesOnDisk(), []);
		// A caller cannot lift the ceiling: whatever it says, the runtime clamps it.
		const huge = await r.call("file_write", {
			id: "c".repeat(32),
			name: "huge.bin",
			size: 1024 * MIB + 1,
			sha256: "0".repeat(64),
			offset: 0,
			data: "",
			maxFileBytes: 10 ** 12,
		});
		assert.equal(huge.isError, true);
		const clamped = await r.call("file_write", {
			id: "d".repeat(32),
			name: "huge.bin",
			size: 1024 * MIB,
			sha256: "0".repeat(64),
			offset: 0,
			data: "",
			maxFileBytes: 10 ** 12,
		});
		// What a caller says is clamped to the ceiling: 1 GiB is the most, never a terabyte.
		assert.notEqual(clamped.isError, true);
		await r.call("end_task", {});
		assert.deepEqual(filesOnDisk(), []);
		r.session.setFileLimit(DEFAULT_MAX_FILE_BYTES);
		await r.call("end_task", {});
	});

	it("a staged file changed on the disk is not uploaded: it is hashed again before use", async () => {
		await r.call("end_task", {});
		const bytes = Buffer.alloc(2000, 9);
		const attach = await r.push("doc.bin", bytes);
		const path = filesOnDisk().find((x) => x.endsWith("/doc.bin"))!;
		appendFileSync(path, "tamper");
		const snap = await r.goto("/upload");
		const action: BrowserAction = {
			type: "upload",
			ref: r.ref(snap, "button", "Invoice"),
			file: "/mnt/data/doc.bin",
			attach,
		};
		const posts = r.fx.hits.uploads.length;
		const res = await r.act([action], [r.grant(snap, action)]);
		assert.equal(res.results[0].ok, false);
		assert.match(res.results[0].error ?? "", /does not match/);
		assert.equal(r.fx.hits.uploads.length, posts);
		await r.call("end_task", {});
	});

	it("an approval for one staged file does not cover another, and the id is not part of what is approved", async () => {
		const one = await r.push("one.bin", Buffer.alloc(500, 1));
		const two = await r.push("two.bin", Buffer.alloc(500, 2));
		const snap = await r.goto("/upload");
		const field = r.ref(snap, "button", "Invoice");
		const act = (attach: typeof one): BrowserAction => ({
			type: "upload",
			ref: field,
			file: `/mnt/data/${attach.name}`,
			attach,
		});
		const forOne = r.grant(snap, act(one));
		// The grant for one.bin used on two.bin.
		const swapped = await r.act([act(two)], [forOne]);
		assert.equal(swapped.results[0].refused, "approval_mismatch", JSON.stringify(swapped));
		// An id that names the other file, with one.bin's name, size and hash: the runtime re-hashes it.
		const crossed = await r.act([act({ ...one, fileId: two.fileId })], [forOne]);
		assert.equal(crossed.results[0].ok, false);
		assert.match(crossed.results[0].error ?? "", /does not match/);
		await r.call("end_task", {});
	});
});

describe("the browser that the runtime connects to", () => {
	it("is local, so a file is named by path and not sent as bytes rebuilt by script in the page", () => {
		// Playwright treats any other browser as elsewhere: an upload is then bytes, built into a File by
		// script in the page's world, and refused above 50 MB.
		assert.equal(isLoopbackEndpoint("ws+unix:///run/user/1000/cerea.sock:/cdp/abc"), true);
		assert.equal(isLoopbackEndpoint("ws://127.0.0.1:9222/devtools/browser/x"), true);
		assert.equal(isLoopbackEndpoint("ws://localhost:9222/x"), true);
		assert.equal(isLoopbackEndpoint("ws://[::1]:9222/x"), true);
		assert.equal(isLoopbackEndpoint("ws://192.168.1.7:9222/x"), false);
		assert.equal(isLoopbackEndpoint("wss://browser.example.com/x"), false);
		assert.equal(isLoopbackEndpoint("not a url"), false);
	});
});
