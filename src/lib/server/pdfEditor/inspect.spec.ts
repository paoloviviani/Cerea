import { describe, expect, it } from "vitest";
import { inspectPdf } from "./inspect";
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
