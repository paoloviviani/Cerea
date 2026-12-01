/**
 * The browser's file limit (ADR 0133) replaces the 30 MB attachment limit for what a browser
 * downloads into a chat, up to the operator's setting; a document is still held to 30 MB, because
 * the reader and the privacy rules work up to that size and a file they could not check is not kept.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { ready, collections } from "$lib/server/database";

await ready;
const { writeAttachmentBytes, writeAttachment, AttachmentTooLargeError } =
	await import("./uploadFile");

const MB = 1024 * 1024;
const csv = (mb: number) => Buffer.alloc(mb * MB, "a,b,c\n");
const asArrayBuffer = (b: Buffer) =>
	b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

describe("writeAttachmentBytes with a maxBytes of the caller's", () => {
	it("stores a 40 MB text file that the 30 MB attachment limit would refuse", async () => {
		const bytes = csv(40);
		await expect(
			writeAttachment(
				new File([new Uint8Array(bytes)], "big.csv", { type: "text/csv" }),
				"conv-big"
			)
		).rejects.toBeInstanceOf(AttachmentTooLargeError);
		const stored = await writeAttachmentBytes(
			{ name: "big.csv", type: "text/csv" },
			asArrayBuffer(bytes),
			"conv-big-2",
			undefined,
			undefined,
			{ skipTranscription: true, maxBytes: 100 * MB }
		);
		expect(stored).toMatchObject({ type: "hash", name: "big.csv" });
		// The stored bytes are what was given, byte for byte.
		const rows = await collections.blobStore.find("files", {
			filename: `conv-big-2-${stored.value}`,
		});
		expect(rows).toHaveLength(1);
		expect(rows[0].length).toBe(bytes.length);
		const back = await collections.blobStore.read("files", rows[0].id);
		expect(createHash("sha256").update(back).digest("hex")).toBe(
			createHash("sha256").update(bytes).digest("hex")
		);
	});

	it("refuses a file one byte over the caller's limit, naming the limit", async () => {
		const limit = 2 * MB;
		const bytes = Buffer.alloc(limit + 1, "x");
		const err = await writeAttachmentBytes(
			{ name: "over.txt", type: "text/plain" },
			asArrayBuffer(bytes),
			"conv-over",
			undefined,
			undefined,
			{ skipTranscription: true, maxBytes: limit }
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AttachmentTooLargeError);
		expect((err as Error).message).toContain("limited to 2 MB");
		const atLimit = await writeAttachmentBytes(
			{ name: "at.txt", type: "text/plain" },
			asArrayBuffer(Buffer.alloc(limit, "x")),
			"conv-at",
			undefined,
			undefined,
			{ skipTranscription: true, maxBytes: limit }
		);
		expect(atLimit).toMatchObject({ type: "hash", name: "at.txt" });
	});

	it("still holds a document to 30 MB: the reader and the privacy rules work up to that size", async () => {
		const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(31 * MB, 0x20)]);
		const err = await writeAttachmentBytes(
			{ name: "huge.pdf", type: "application/pdf" },
			asArrayBuffer(pdf),
			"conv-pdf",
			undefined,
			undefined,
			{ skipTranscription: true, maxBytes: 100 * MB }
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AttachmentTooLargeError);
		expect((err as Error).message).toMatch(/document of 31\.0 MB.*privacy rules.*30 MB/);
		const stored = await collections.blobStore.find("files", {
			filename: { $regex: "^conv-pdf-" },
		});
		expect(stored).toHaveLength(0);
	});

	it("leaves the default limit alone for every other caller", async () => {
		const err = await writeAttachment(
			new File([new Uint8Array(csv(31))], "x.csv", { type: "text/csv" }),
			"conv-default"
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AttachmentTooLargeError);
		expect((err as Error).message).toContain("limited to 30 MB");
	});
});
