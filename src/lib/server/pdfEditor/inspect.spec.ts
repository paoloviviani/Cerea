import { readFileSync } from "node:fs";
import { deflateSync, createDeflate } from "node:zlib";
import { describe, expect, it } from "vitest";
import { INSPECT_MEMORY_BUDGET_BYTES, inspectPdf } from "./inspect";
import { emptySignatureFieldPdf, plainPdf, signedPdf } from "./testPdfs";
import { pdfReadOnlyReason } from "#lib/utils/pdfSave.ts";
import { hasSignatureByteRange } from "#lib/utils/pdfSignature.ts";

/** What the page decides for the same bytes, with the same pdf.js calls. */
async function pageReason(bytes: Buffer) {
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
	try {
		return await pdfReadOnlyReason((await task.promise) as never, new Uint8Array(bytes));
	} finally {
		await task.destroy();
	}
}

/** A PDF that only mentions a byte range: a placeholder nobody filled in. */
const placeholder = () =>
	Buffer.concat([plainPdf(), Buffer.from("% /ByteRange [0 ********** ********** **********]\n")]);

describe("which PDFs are signed, in the page and on the server alike", () => {
	it.each([
		["an empty signature field", emptySignatureFieldPdf, false],
		["a placeholder byte range", placeholder, false],
		["a plain file", plainPdf, false],
		["a signature with a value", signedPdf, true],
		["a signature the form does not announce", () => signedPdf(false), true],
	])("%s", async (_name, make, signed) => {
		const bytes = make();
		expect(await inspectPdf(bytes)).toMatchObject({ ok: true, signed });
		expect(await pageReason(bytes)).toBe(signed ? "signed" : null);
	});

	it("finds a byte range only with both spans inside the file", () => {
		const range = (text: string) => hasSignatureByteRange(new TextEncoder().encode(text));
		expect(range(`/ByteRange [0 1 2 3]${" ".repeat(10)}`)).toBe(true);
		expect(range("/ByteRange [0 100 200 50]")).toBe(false);
		expect(range("/ByteRange [1 1 2 3]")).toBe(false);
	});
});

/** `megabytes` of zeros, deflated twice: a few kilobytes on the wire. */
async function doublyDeflated(megabytes: number): Promise<Buffer> {
	const deflate = createDeflate({ level: 9 });
	const chunks: Buffer[] = [];
	deflate.on("data", (chunk: Buffer) => chunks.push(chunk));
	const done = new Promise((resolve) => deflate.on("end", resolve));
	const zeros = Buffer.alloc(1024 * 1024);
	for (let i = 0; i < megabytes; i += 1) {
		if (!deflate.write(zeros)) await new Promise((resolve) => deflate.once("drain", resolve));
	}
	deflate.end();
	await done;
	return deflateSync(Buffer.concat(chunks), { level: 9 });
}

/** A PDF whose page tree is in an object stream that inflates to `megabytes`. */
async function inflatingPdf(megabytes: number): Promise<Buffer> {
	const packed = await doublyDeflated(megabytes);
	const parts: Buffer[] = [Buffer.from("%PDF-1.7\n")];
	let length = parts[0].length;
	const offsets: number[] = [];
	const add = (part: string | Buffer) => {
		const bytes = Buffer.from(part as string, "latin1");
		parts.push(bytes);
		length += bytes.length;
	};
	const object = (n: number, dictionary: string, stream?: Buffer) => {
		offsets[n] = length;
		add(`${n} 0 obj\n${dictionary}\n`);
		if (stream) {
			add("stream\n");
			add(stream);
			add("\nendstream\n");
		}
		add("endobj\n");
	};
	object(1, "<< /Type /Catalog /Pages 4 0 R >>");
	object(
		2,
		`<< /Type /ObjStm /N 1 /First 4 /Filter [/FlateDecode /FlateDecode] /Length ${packed.length} >>`,
		packed
	);
	const at = length;
	offsets[3] = at;
	// The cross-reference stream: object 4 is inside the object stream 2.
	const entries = Buffer.alloc(5 * 7);
	const entry = (n: number, type: number, field: number, last: number) => {
		entries.writeUInt8(type, n * 7);
		entries.writeUInt32BE(field, n * 7 + 1);
		entries.writeUInt16BE(last, n * 7 + 5);
	};
	entry(0, 0, 0, 65535);
	entry(1, 1, offsets[1], 0);
	entry(2, 1, offsets[2], 0);
	entry(3, 1, at, 0);
	entry(4, 2, 2, 0);
	object(3, `<< /Type /XRef /Size 5 /W [1 4 2] /Root 1 0 R /Length ${entries.length} >>`, entries);
	add(`startxref\n${at}\n%%EOF\n`);
	return Buffer.concat(parts);
}

const highWater = () =>
	Number(/VmHWM:\s+(\d+)/.exec(readFileSync("/proc/self/status", "utf8"))?.[1] ?? 0) * 1024;

describe("a file that decompresses into far more than it is", () => {
	it.runIf(process.platform === "linux")(
		"is stopped at the memory budget, in a process of its own",
		{ timeout: 60_000 },
		async () => {
			const bomb = await inflatingPdf(1536);
			expect(bomb.length).toBeLessThan(100_000);
			const before = highWater();
			let peak = 0;
			const result = await inspectPdf(bomb, { onPeak: (bytes) => (peak = bytes) });
			expect(result).toEqual({ ok: false, reason: "not_pdf" });
			// It got to the budget and no further (one look late at most).
			expect(peak).toBeGreaterThan(INSPECT_MEMORY_BUDGET_BYTES / 2);
			expect(peak).toBeLessThan(INSPECT_MEMORY_BUDGET_BYTES + 256 * 1024 * 1024);
			// The server's own memory stayed flat.
			expect(highWater() - before).toBeLessThan(128 * 1024 * 1024);
		}
	);

	it("is also stopped at the time limit", async () => {
		expect(await inspectPdf(plainPdf(), { timeoutMs: 1 })).toEqual({
			ok: false,
			reason: "not_pdf",
		});
		expect(await inspectPdf(plainPdf())).toMatchObject({ ok: true });
	});
});
