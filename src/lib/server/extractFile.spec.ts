import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	extract: vi.fn(),
	resolved: vi.fn(),
	selects: vi.fn(),
	direct: vi.fn(),
	pageCount: vi.fn(),
}));

vi.mock("#lib/server/files/extractDocument.ts", async () => {
	const actual = await vi.importActual<typeof import("#lib/server/files/extractDocument.ts")>(
		"#lib/server/files/extractDocument.ts"
	);
	return {
		...actual,
		extractDocument: mocks.extract,
		resolvedReader: mocks.resolved,
		readerSelectsPages: mocks.selects,
		directOcrConfigured: mocks.direct,
	};
});
vi.mock("#lib/server/files/pdfPageCount.ts", () => ({ pdfPageCount: mocks.pageCount }));
vi.mock("#lib/server/config.ts", () => ({ config: {} }));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { extractDocumentForUser, classifyDocument } = await import("./extractFile");

const pdf = () => new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
const png = () =>
	new Uint8Array([
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
		0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
	]);

beforeEach(() => {
	vi.clearAllMocks();
	mocks.resolved.mockResolvedValue("markitdown");
	mocks.selects.mockResolvedValue(false);
	mocks.direct.mockReturnValue(false);
	mocks.pageCount.mockResolvedValue(10);
	mocks.extract.mockResolvedValue({
		ok: true,
		text: "# Title",
		pages: 10,
		unpaged: true,
		readerModel: "markitdown",
	});
});

describe("classifyDocument", () => {
	it("goes by the bytes, not the name", async () => {
		expect(await classifyDocument(pdf(), "notes.txt")).toBe("application/pdf");
		expect(await classifyDocument(png(), "scan.pdf")).toBe("image/png");
		expect(await classifyDocument(new TextEncoder().encode("just text"), "a.pdf")).toBeNull();
	});
});

describe("extractDocumentForUser", () => {
	it("returns the text, the reader and a hash", async () => {
		const out = await extractDocumentForUser({ token: "t", bytes: pdf(), name: "a.pdf" });
		expect(out).toMatchObject({
			ok: true,
			text: "# Title",
			reader: "markitdown",
			mime: "application/pdf",
			wholeRead: false,
			pagesIgnored: false,
		});
		expect(out.ok && out.sha256).toMatch(/^[0-9a-f]{64}$/);
	});

	it("needs a sign-in, a supported type and a size under 30 MB, before any call", async () => {
		expect(
			await extractDocumentForUser({ token: undefined, bytes: pdf(), name: "a.pdf" })
		).toMatchObject({
			ok: false,
			kind: "no-credential",
			status: 401,
		});
		expect(
			await extractDocumentForUser({
				token: "t",
				bytes: new TextEncoder().encode("hi"),
				name: "a.txt",
			})
		).toMatchObject({ ok: false, kind: "unsupported", status: 415 });
		const big = new Uint8Array(30 * 1024 * 1024 + 1);
		big.set(pdf());
		expect(await extractDocumentForUser({ token: "t", bytes: big, name: "big.pdf" })).toMatchObject(
			{
				ok: false,
				status: 413,
				reason: expect.stringContaining("30 MB"),
			}
		);
		expect(mocks.extract).not.toHaveBeenCalled();
	});

	it("says so when no reader is set up", async () => {
		mocks.resolved.mockResolvedValue(null);
		expect(await extractDocumentForUser({ token: "t", bytes: pdf(), name: "a.pdf" })).toMatchObject(
			{
				ok: false,
				kind: "no-reader",
				status: 503,
			}
		);
	});

	it("refuses an image where only a direct PDF-only endpoint reads", async () => {
		mocks.direct.mockReturnValue(true);
		expect(await extractDocumentForUser({ token: "t", bytes: png(), name: "a.png" })).toMatchObject(
			{
				ok: false,
				status: 415,
			}
		);
	});

	it("sends the page range to a reader that selects pages", async () => {
		mocks.selects.mockResolvedValue(true);
		mocks.extract.mockResolvedValue({ ok: true, text: "p2\n\np3", pages: 2, pagesSelected: true });
		const out = await extractDocumentForUser({
			token: "t",
			bytes: pdf(),
			name: "a.pdf",
			pages: [3, 2, 2],
		});
		expect(mocks.extract.mock.calls[0][0].pages).toEqual([2, 3]);
		expect(out).toMatchObject({ ok: true, pagesSelected: true, wholeRead: false });
	});

	it("reads the whole document when the reader cannot select pages, and cuts a per-page answer to the range", async () => {
		mocks.extract.mockResolvedValue({
			ok: true,
			text: "one\n\ntwo\n\nthree",
			pages: 3,
			pageEntries: [
				{ page: 1, text: "one" },
				{ page: 2, text: "two" },
				{ page: 3, text: "three" },
			],
		});
		const out = await extractDocumentForUser({
			token: "t",
			bytes: pdf(),
			name: "a.pdf",
			pages: [2],
		});
		expect(mocks.extract.mock.calls[0][0].pages).toBeUndefined();
		expect(out).toMatchObject({ ok: true, text: "two", wholeRead: true, pagesIgnored: false });
	});

	it("reports the range as ignored when the reader gives one block", async () => {
		const out = await extractDocumentForUser({
			token: "t",
			bytes: pdf(),
			name: "a.pdf",
			pages: [2],
		});
		expect(out).toMatchObject({ ok: true, text: "# Title", wholeRead: true, pagesIgnored: true });
	});

	it("names a page past the end of the document", async () => {
		mocks.pageCount.mockResolvedValue(4);
		const out = await extractDocumentForUser({
			token: "t",
			bytes: pdf(),
			name: "a.pdf",
			pages: [2, 9],
		});
		expect(out).toMatchObject({
			ok: false,
			status: 422,
			reason: expect.stringContaining("4 pages"),
		});
		expect(mocks.extract).not.toHaveBeenCalled();
	});

	it("passes the reader's own failure and a privacy withholding through", async () => {
		mocks.extract.mockResolvedValue({
			ok: false,
			kind: "refused",
			status: 403,
			reason: "A privacy rule refused it.",
			withheld: { rule: "no-pii" },
		});
		expect(await extractDocumentForUser({ token: "t", bytes: pdf(), name: "a.pdf" })).toEqual({
			ok: false,
			kind: "refused",
			status: 403,
			reason: "A privacy rule refused it.",
			withheld: { rule: "no-pii" },
		});
	});

	it("passes the user's chosen reader on", async () => {
		await extractDocumentForUser({
			token: "t",
			bytes: pdf(),
			name: "a.pdf",
			readerModel: "mistral-ocr",
		});
		expect(mocks.extract.mock.calls[0][0].readerModel).toBe("mistral-ocr");
		expect(mocks.resolved.mock.calls[0][0].readerModel).toBe("mistral-ocr");
	});
});

describe("a read the caller gives up", () => {
	const input = () => ({ token: "t", bytes: pdf(), name: "a.pdf" });

	it("hands the signal to the reader's call", async () => {
		const { signal } = new AbortController();
		await extractDocumentForUser({ ...input(), signal });
		expect(mocks.extract.mock.calls[0][0].signal).toBe(signal);
	});

	it("reads nothing when already given up", async () => {
		const signal = AbortSignal.abort();
		await expect(extractDocumentForUser({ ...input(), signal })).rejects.toBe(signal.reason);
		expect(mocks.resolved).not.toHaveBeenCalled();
		expect(mocks.extract).not.toHaveBeenCalled();
	});
});
