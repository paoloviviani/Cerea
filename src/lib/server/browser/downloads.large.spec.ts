/**
 * A big download, end to end on Cerea's side (ADR 0133): the runtime lists it by id and sha256, the
 * loop's pull reads it in chunks, and it lands in the real attachment store byte for byte. Bigger
 * than the 30 MB attachment limit, within the browser's.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { ready, collections } from "$lib/server/database";
import { FakeBrowserRuntime } from "./fakeRuntime";
import { pullFile } from "./fileTransfer";
import { FILE_CHUNK_BYTES } from "./contract";

await ready;
const { saveBrowserDownloads } = await import("./downloads");

const MB = 1024 * 1024;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const page = { id: "p", url: "https://x.example/", title: "x", elements: [] };

describe("a download larger than the attachment limit", () => {
	it("is pulled in chunks and stored in the conversation byte for byte", async () => {
		const bytes = Buffer.alloc(41 * MB, "col1,col2\n1,2\n");
		const runtime = new FakeBrowserRuntime([page]);
		// Hand the fake a captured file directly: what an approved download action leaves behind.
		(runtime as unknown as { captured: unknown[] }).captured.push({
			name: "dataset.csv",
			mime: "text/csv",
			content: bytes,
			actionIndex: 0,
			grantId: "g",
		});
		const { files } = await runtime.download();
		expect(files).toHaveLength(1);
		expect(files[0].base64).toBeUndefined();
		const conversationId = new ObjectId();
		const emitted: Array<{ sha: string }> = [];
		const [saved] = await saveBrowserDownloads(
			files,
			{
				conversationId,
				maxBytes: 100 * MB,
				emitFile: (u) => void emitted.push(u as unknown as { sha: string }),
			},
			(file) => pullFile(runtime, file, 100 * MB)
		);
		expect(saved).toMatchObject({ name: "dataset.csv", saved: true, size: bytes.length });
		const reads = runtime.chunks.filter((c) => c.tool === "file_read");
		expect(reads.length).toBe(Math.ceil(bytes.length / FILE_CHUNK_BYTES));
		expect(Math.max(...reads.map((c) => c.length))).toBeLessThanOrEqual(FILE_CHUNK_BYTES);
		const rows = await collections.blobStore.find("files", {
			filename: `${conversationId.toString()}-${emitted[0].sha}`,
		});
		expect(rows).toHaveLength(1);
		expect(rows[0].length).toBe(bytes.length);
		const back = await collections.blobStore.read("files", rows[0].id);
		expect(sha(back)).toBe(sha(bytes));
	});

	it("is refused over the deployment's limit with its size and the limit, and nothing is stored", async () => {
		const bytes = Buffer.alloc(3 * MB + 1, "a,b\n");
		const runtime = new FakeBrowserRuntime([page]);
		(runtime as unknown as { captured: unknown[] }).captured.push({
			name: "over.csv",
			mime: "text/csv",
			content: bytes,
			actionIndex: 0,
			grantId: "g",
		});
		const { files } = await runtime.download();
		const conversationId = new ObjectId();
		const [saved] = await saveBrowserDownloads(
			files,
			{ conversationId, maxBytes: 3 * MB },
			(file) => pullFile(runtime, file, 3 * MB)
		);
		expect(saved.saved).toBe(false);
		expect(saved.note).toContain("3.1 MB is over this deployment's 3 MB limit");
		expect(runtime.chunks.filter((c) => c.tool === "file_read")).toEqual([]);
		const rows = await collections.blobStore.find("files", {
			filename: { $regex: `^${conversationId.toString()}-` },
		});
		expect(rows).toEqual([]);
	});
});
