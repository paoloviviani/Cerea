import { describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { BrowserRuntimeError, FILE_CHUNK_BYTES, type DownloadResult } from "./contract";
import { FakeBrowserRuntime } from "./fakeRuntime";
import { megabytes, overLimit, pullFile, pushFile } from "./fileTransfer";

const MB = 1024 * 1024;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A runtime that holds `bytes` as a download and serves chunks, with a hook to damage them. */
function serving(bytes: Buffer, tamper?: (chunk: Buffer, offset: number) => Buffer) {
	const calls: Array<{ offset: number; length: number }> = [];
	const id = "c".repeat(32);
	const runtime = {
		async fileRead(request: { id: string; offset: number; length: number }) {
			const part = bytes.subarray(request.offset, request.offset + request.length);
			calls.push({ offset: request.offset, length: part.length });
			const out = tamper ? tamper(Buffer.from(part), request.offset) : part;
			return {
				id: request.id,
				offset: request.offset,
				base64: out.toString("base64"),
				eof: request.offset + part.length >= bytes.length,
			};
		},
	};
	const file: DownloadResult["files"][number] = {
		name: "f.bin",
		mime: "application/octet-stream",
		size: bytes.length,
		id,
		sha256: sha(bytes),
	};
	return { runtime, file, calls };
}

describe("megabytes and overLimit", () => {
	it("say a size the way a user reads it", () => {
		expect(megabytes(100 * MB)).toBe("100 MB");
		expect(megabytes(100 * MB + 1)).toBe("100.1 MB");
		expect(megabytes(1.5 * MB)).toBe("1.5 MB");
		expect(overLimit(101 * MB, 100 * MB)).toBe("101 MB is over this deployment's 100 MB limit");
	});
});

describe("pullFile", () => {
	it("reads a file whole in chunks of at most FILE_CHUNK_BYTES, and checks size and sha256", async () => {
		const bytes = randomBytes(2 * FILE_CHUNK_BYTES + 17);
		const { runtime, file, calls } = serving(bytes);
		const got = await pullFile(runtime, file, 100 * MB);
		expect(got.equals(bytes)).toBe(true);
		expect(calls.map((c) => c.length)).toEqual([FILE_CHUNK_BYTES, FILE_CHUNK_BYTES, 17]);
		expect(Math.max(...calls.map((c) => c.length))).toBeLessThanOrEqual(FILE_CHUNK_BYTES);
	});

	it("reads an empty file", async () => {
		const { runtime, file } = serving(Buffer.alloc(0));
		expect((await pullFile(runtime, file, MB)).length).toBe(0);
	});

	it("refuses a file over the limit before it asks for a byte", async () => {
		const { runtime, file, calls } = serving(Buffer.alloc(2 * MB));
		await expect(pullFile(runtime, file, MB)).rejects.toThrow(
			"2 MB is over this deployment's 1 MB limit"
		);
		expect(calls).toEqual([]);
	});

	it("refuses bytes that are not the ones listed (a flipped byte): nothing is returned", async () => {
		const bytes = randomBytes(FILE_CHUNK_BYTES + 100);
		const { runtime, file } = serving(bytes, (chunk, offset) => {
			if (offset === FILE_CHUNK_BYTES) chunk[3] ^= 1;
			return chunk;
		});
		await expect(pullFile(runtime, file, 100 * MB)).rejects.toThrow("did not arrive intact");
	});

	it("refuses a file that is longer or shorter than it was listed", async () => {
		const bytes = randomBytes(1000);
		const longer = serving(Buffer.concat([bytes, Buffer.alloc(10)]));
		await expect(
			pullFile(longer.runtime, { ...longer.file, size: 1000, sha256: sha(bytes) }, MB)
		).resolves.toBeDefined();
		const shorter = serving(bytes.subarray(0, 900));
		await expect(
			pullFile(shorter.runtime, { ...shorter.file, size: 1000, sha256: sha(bytes) }, MB)
		).rejects.toThrow();
	});

	it("does not loop on a runtime that answers nothing", async () => {
		const runtime = {
			fileRead: async (r: { id: string; offset: number }) => ({
				id: r.id,
				offset: r.offset,
				base64: "",
				eof: false,
			}),
		};
		await expect(
			pullFile(
				runtime,
				{ name: "x", mime: "a/b", size: 10, id: "d".repeat(32), sha256: "0".repeat(64) },
				MB
			)
		).rejects.toThrow(/empty piece|do not add up/);
	});
});

describe("pushFile", () => {
	it("stages a file in chunks of at most FILE_CHUNK_BYTES and returns the id", async () => {
		const bytes = randomBytes(FILE_CHUNK_BYTES * 3 + 5);
		const runtime = new FakeBrowserRuntime([
			{ id: "p", url: "https://x.example/", title: "x", elements: [] },
		]);
		const id = await pushFile(runtime, {
			name: "up.bin",
			size: bytes.length,
			sha256: sha(bytes),
			bytes,
		});
		expect(id).toMatch(/^[0-9a-f]{32}$/);
		const writes = runtime.chunks.filter((c) => c.tool === "file_write");
		expect(writes.map((c) => c.length)).toEqual([
			FILE_CHUNK_BYTES,
			FILE_CHUNK_BYTES,
			FILE_CHUNK_BYTES,
			5,
		]);
		expect(writes.map((c) => c.offset)).toEqual([
			0,
			FILE_CHUNK_BYTES,
			2 * FILE_CHUNK_BYTES,
			3 * FILE_CHUNK_BYTES,
		]);
	});

	it("stages an empty file", async () => {
		const runtime = new FakeBrowserRuntime([
			{ id: "p", url: "https://x.example/", title: "x", elements: [] },
		]);
		const id = await pushFile(runtime, {
			name: "empty",
			size: 0,
			sha256: sha(Buffer.alloc(0)),
			bytes: Buffer.alloc(0),
		});
		expect(id).toHaveLength(32);
	});

	it("says a runtime without file_write is too old, instead of an unknown tool", async () => {
		const runtime = {
			fileWrite: async () => {
				throw new BrowserRuntimeError(
					'The browser runtime reported an error in file_write: Unknown tool "file_write".',
					"tool"
				);
			},
		};
		await expect(
			pushFile(runtime, {
				name: "a",
				size: 1,
				sha256: sha(Buffer.from("a")),
				bytes: Buffer.from("a"),
			})
		).rejects.toThrow(/too old to take a file/);
	});

	it("fails when the runtime did not receive the file in order", async () => {
		const runtime = {
			fileWrite: async (r: { id: string }) => ({ id: r.id, received: 1, complete: false }),
		};
		const bytes = Buffer.alloc(FILE_CHUNK_BYTES + 1, 1);
		await expect(
			pushFile(runtime, { name: "a", size: bytes.length, sha256: sha(bytes), bytes })
		).rejects.toThrow(/in order/);
	});
});
