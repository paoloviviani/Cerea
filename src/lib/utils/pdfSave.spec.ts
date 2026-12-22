import { describe, it, expect, vi, afterEach } from "vitest";
import type { PdfDocument } from "#lib/utils/pdfRender.ts";
import { pdfReadOnlyReason, savedVersionNumbers, savePdf } from "#lib/utils/pdfSave.ts";
import { unsafeEditorClipboard } from "#lib/utils/pdfEditor.ts";

const doc = (encrypted: string | null, signatures: unknown[] | null) =>
	({
		getMetadata: async () => ({ info: { EncryptFilterName: encrypted } }),
		getSignatures: async () => signatures,
	}) as unknown as PdfDocument;
const bytes = (text: string) => new TextEncoder().encode(text);

describe("pdfReadOnlyReason", () => {
	it("says encrypted, also when the file opened with no password", async () => {
		expect(await pdfReadOnlyReason(doc("Standard", null), bytes("%PDF"))).toBe("encrypted");
	});

	it("says signed for a signature pdf.js lists or a byte range in the file", async () => {
		expect(await pdfReadOnlyReason(doc(null, [{}]), bytes("%PDF"))).toBe("signed");
		expect(await pdfReadOnlyReason(doc(null, null), bytes("/ /ByteRange [0 1 2 3]"))).toBe(
			"signed"
		);
	});

	it("lets any other file be edited", async () => {
		expect(await pdfReadOnlyReason(doc(null, null), bytes("/ByteRang /Byte"))).toBeNull();
	});
});

describe("savedVersionNumbers", () => {
	const v = (sha256: string, version: number) => ({
		name: "r.pdf",
		size: 1,
		sha256,
		version,
		messageId: "m1",
	});

	const after = (
		origin: "attachment" | "output",
		sha256: string,
		version = 3,
		supersededVersion = 2
	) => ({
		sha256: "c",
		version,
		supersededVersion,
		supersededSha256: sha256,
		supersededOrigin: origin,
	});

	it("says the panel's number, which does not count the attachment", () => {
		expect(savedVersionNumbers([v("b", 1), v("c", 2)], { sha256: "c", version: 3 })).toEqual({
			version: 2,
		});
	});

	it("numbers a superseded saved file as the panel does, found by its bytes", () => {
		expect(savedVersionNumbers([v("b", 1), v("c", 2)], after("output", "b"))).toEqual({
			version: 2,
			superseded: 1,
		});
		// The assistant's turn has replaced those bytes in its version since.
		const updated = { ...v("e", 1), earlierShas: ["b"] };
		expect(savedVersionNumbers([updated, v("c", 2)], after("output", "b"))).toEqual({
			version: 2,
			superseded: 1,
		});
	});

	it("gives a superseded attachment no number", () => {
		expect(savedVersionNumbers([v("b", 1), v("c", 2)], after("attachment", "a", 4, 3))).toEqual({
			version: 2,
			superseded: null,
		});
	});

	it("names no number when the superseded saved file is not listed here", () => {
		// Another window saved it: the panel counts one short, and `b` is not the one superseded.
		expect(savedVersionNumbers([v("b", 1), v("c", 2)], after("output", "d", 4, 3))).toEqual({
			version: null,
			superseded: null,
		});
		expect(savedVersionNumbers([v("c", 1)], after("output", "d"))).toEqual({
			version: null,
			superseded: null,
		});
	});

	it("names no number when the answer does not say what was superseded", () => {
		const saved = { sha256: "c", version: 3, supersededVersion: 2 };
		expect(savedVersionNumbers([v("b", 1), v("c", 2)], saved)).toEqual({
			version: null,
			superseded: null,
		});
	});

	it("keeps the server's number when the panel does not list the save", () => {
		expect(savedVersionNumbers([], { sha256: "c", version: 3 })).toEqual({ version: 3 });
	});
});

describe("savePdf", () => {
	afterEach(() => vi.unstubAllGlobals());
	const input = {
		conversationId: "c1",
		name: "out/report.pdf",
		baseSha: "a".repeat(64),
		messageId: "m1",
		saveKey: "0123456789abcdef",
		bytes: bytes("%PDF-1.7"),
	};
	const answer = (body: unknown, status = 200, type = "application/json") =>
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(typeof body === "string" ? body : JSON.stringify(body), {
						status,
						headers: { "content-type": type },
					})
			)
		);

	it("tells a second save apart from too many saves", async () => {
		answer({ reason: "save_running", message: "x" }, 429);
		expect(await savePdf(input)).toMatchObject({
			ok: false,
			message: expect.stringContaining("Another save of yours is still running"),
		});
		answer({ message: "x" }, 429);
		expect(await savePdf(input)).toMatchObject({
			message: expect.stringContaining("Too many PDFs"),
		});
	});

	it("posts the file with its name, base and message", async () => {
		answer({ unchanged: true });
		expect(await savePdf(input)).toEqual({ ok: true, unchanged: true });
		const [url, init] = vi.mocked(fetch).mock.calls[0];
		expect(String(url)).toMatch(/\/conversation\/c1\/pdf-edit$/);
		const form = init?.body as FormData;
		// The name the store keeps, without the run's folder.
		expect(form.get("name")).toBe("report.pdf");
		expect(form.get("saveKey")).toBe("0123456789abcdef");
		expect(form.get("baseSha")).toBe(input.baseSha);
		expect(form.get("messageId")).toBe("m1");
		expect((form.get("file") as File).name).toBe("report.pdf");
	});

	it.each([
		["a sign-in page", "<html>", 200, "text/html", "signed out"],
		["a 401", { message: "no" }, 401, "application/json", "signed out"],
		["too large", "big", 413, "text/plain", "too large"],
		[
			"a full chat",
			{ message: "x", reason: "storage_full" },
			413,
			"application/json",
			"limit for saved files",
		],
		["a signed file", { message: "x", reason: "signed" }, 400, "application/json", "signed"],
		["another refusal", { message: "Not a PDF." }, 400, "application/json", "Not a PDF."],
		["a bare failure", "oops", 500, "text/plain", "not saved"],
	])("explains %s", async (_label, body, status, type, words) => {
		answer(body, status, type);
		const result = await savePdf(input);
		expect(result.ok).toBe(false);
		expect(result.ok ? "" : result.message.toLowerCase()).toContain(words.toLowerCase());
	});

	it("gives up on a save that gets no answer, so it can be sent again", async () => {
		const stalled = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(stalled.signal);
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_url: string, init: RequestInit) =>
					new Promise<Response>((_resolve, reject) =>
						init.signal?.addEventListener("abort", () => reject(init.signal?.reason))
					)
			)
		);
		const saving = savePdf(input);
		expect(timeout).toHaveBeenCalledWith(2 * 60 * 1000);
		stalled.abort(new DOMException("timed out", "TimeoutError"));
		const result = await saving;
		expect(result.ok ? "" : result.message).toContain("could not be reached");
		timeout.mockRestore();
	});

	it("asks to try again when the file could not be checked", async () => {
		answer({ message: "The PDF could not be checked. Try again in a moment." }, 503);
		const result = await savePdf(input);
		expect(result.ok ? "" : result.message).toBe(
			"Not saved. Your changes are still here; try again."
		);
	});

	it("says when the server cannot be reached", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("offline");
			})
		);
		expect((await savePdf(input)).ok).toBe(false);
	});
});

describe("unsafeEditorClipboard", () => {
	it("stops a pasted picture that names an address", () => {
		for (const bitmapUrl of ["https://example.test/a.png", "/api/x", "data:text/html,x", 1]) {
			expect(unsafeEditorClipboard(JSON.stringify([{ a: [{ bitmapUrl }] }]))).toBe(true);
		}
		expect(unsafeEditorClipboard("not json")).toBe(true);
	});

	it("lets pdf.js's own copies through", () => {
		expect(unsafeEditorClipboard("")).toBe(false);
		expect(unsafeEditorClipboard(JSON.stringify([{ bitmapUrl: "data:image/png;base64,x" }]))).toBe(
			false
		);
		expect(unsafeEditorClipboard(JSON.stringify([{ annotationType: 3, value: "hi" }]))).toBe(false);
	});
});
