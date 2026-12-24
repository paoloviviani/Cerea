import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("#lib/server/config.ts", () => ({ config: {} }));

const createDocument = vi.fn();
const isDocumentsConfigured = vi.fn(() => true);
vi.mock("#lib/server/documents/client.ts", async () => {
	const actual = await vi.importActual<typeof import("#lib/server/documents/client.ts")>(
		"#lib/server/documents/client.ts"
	);
	return { ...actual, createDocument, isDocumentsConfigured };
});
const convertHtmlToPdf = vi.fn();
const isGotenbergEnabled = vi.fn(() => false);
vi.mock("#lib/server/office/gotenberg.ts", async () => {
	const actual = await vi.importActual<typeof import("#lib/server/office/gotenberg.ts")>(
		"#lib/server/office/gotenberg.ts"
	);
	return { ...actual, convertHtmlToPdf, isGotenbergEnabled };
});

const {
	ExportError,
	MAX_PICTURES,
	exportFailure,
	exportNativeDocument,
	inlinePictures,
	pictureReferences,
	preparePictures,
	rewritePictures,
	stripFrontMatter,
} = await import("./nativeExport");
const { ConversionError } = await import("#lib/server/office/gotenberg.ts");
const { DocumentsError } = await import("#lib/server/documents/client.ts");

const PNG_B64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG = `data:image/png;base64,${PNG_B64}`;

beforeEach(() => {
	createDocument.mockReset();
	convertHtmlToPdf.mockReset();
	isDocumentsConfigured.mockReturnValue(true);
	isGotenbergEnabled.mockReturnValue(false);
	createDocument.mockResolvedValue({
		bytes: Buffer.from("PK-docx"),
		content_type: "application/x-docx",
		notes: ["a note"],
	});
	convertHtmlToPdf.mockResolvedValue(Buffer.from("%PDF-1.7 fake"));
});

describe("front matter and picture references", () => {
	it("strips a leading front-matter block like the document service does", () => {
		expect(stripFrontMatter("---\ntitle: T\n---\n# Body")).toBe("# Body");
		expect(stripFrontMatter("# No front matter\n---\nrule")).toBe("# No front matter\n---\nrule");
		expect(stripFrontMatter("---\nnever closed\n")).toBe("---\nnever closed\n");
	});

	it("finds each picture once and skips fenced code", () => {
		const md = [
			`![a](${PNG})`,
			'text ![b](chat-file:1 "title") more',
			"```",
			"![c](https://not-a-picture.example/x.png)",
			"```",
			"![d](<chat-file:1>)",
			"![e](chat-file:2)",
		].join("\n");
		expect(pictureReferences(md)).toEqual([PNG, "chat-file:1", "chat-file:2"]);
	});

	it("sees a picture with brackets in its alt text or a single-quoted title", () => {
		expect(pictureReferences("![a [1]](x.png) ![b\\]](y.png 'T')")).toEqual(["x.png", "y.png"]);
	});

	it.each([
		["a CRLF fence", "```\r\n![x](no.png)\r\n```\r\n\r\n![y](yes.png)", ["yes.png"]],
		["indented code", "Text\n\n    ![x](no.png)", []],
		["an HTML comment", "<!-- ![x](no.png) -->", []],
		["escaped quotes in a title", '![x](yes.png "a \\"b\\"")', ["yes.png"]],
		["escaped parentheses", "![x](chart\\(1\\).png)", ["chart(1).png"]],
		["stray backticks", "- a `\n- ![x](yes.png) `", ["yes.png"]],
		["a fence open in a quote", "> ```\n\n![x](yes.png)", ["yes.png"]],
		["a picture in a picture", "![a ![b](in.png)](out.png)", ["in.png", "out.png"]],
		["a name with spaces, which is text to a reader", "![x](my chart.png)", []],
	])("reads %s as a parser does", (_what, markdown, refs) => {
		expect(pictureReferences(markdown)).toEqual(refs);
	});

	it("rewrites only the address, also of a picture in a picture", () => {
		const md = '![a ![b](<in.png>) c](out.png  "t")\r\n';
		expect(rewritePictures(md, (r) => `long-${r}`)).toBe(
			'![a ![b](long-in.png) c](long-out.png  "t")\r\n'
		);
		expect(rewritePictures(md, (r) => r)).toBe(md);
	});

	it("says when a document is too tangled to look through", () => {
		expect(() => pictureReferences(`![x](a.png) ${"[l](u) ".repeat(2500)}`)).toThrow(ExportError);
	});

	it("rewrites addresses and keeps alt text and titles", () => {
		expect(rewritePictures('![alt](x.png "t")', (r) => `y-${r}`)).toBe('![alt](y-x.png "t")');
	});
});

describe("preparePictures", () => {
	it("names a data: picture img-1.png and rewrites the Markdown", async () => {
		const out = await preparePictures(`![x](${PNG})\n\n![again](${PNG})`);
		expect(out.pictures).toHaveLength(1);
		expect(out.pictures[0]).toMatchObject({ name: "img-1.png", mime: "image/png" });
		expect(out.markdown).toBe("![x](img-1.png)\n\n![again](img-1.png)");
	});

	it("resolves stored references through the caller", async () => {
		const png = Buffer.from(PNG_B64, "base64");
		const resolve = vi.fn(async (ref: string) =>
			ref === "chat-file:7" ? { bytes: png, mime: "image/png" } : undefined
		);
		const out = await preparePictures("![x](chat-file:7)", resolve);
		expect(resolve).toHaveBeenCalledWith("chat-file:7");
		expect(out.pictures[0].bytes.equals(png)).toBe(true);
		await expect(preparePictures("![x](chat-file:9)", resolve)).rejects.toThrow(/not stored/);
		await expect(preparePictures("![x](chat-file:9)")).rejects.toThrow(/not stored/);
	});

	it("turns a large opaque WebP into JPEG, a large transparent one into PNG", async () => {
		const noise = async (channels: 3 | 4) => {
			const [width, height] = [1200, 1200];
			const raw = randomBytes(width * height * channels);
			const webp = await sharp(raw, { raw: { width, height, channels } })
				.webp({ quality: 60 })
				.toBuffer();
			return `![w](data:image/webp;base64,${webp.toString("base64")})`;
		};
		const opaque = await preparePictures(await noise(3));
		expect(opaque.pictures[0]).toMatchObject({ name: "img-1.jpg", mime: "image/jpeg" });
		expect(opaque.markdown).toBe("![w](img-1.jpg)");
		expect((await sharp(opaque.pictures[0].bytes).metadata()).format).toBe("jpeg");

		const clear = await preparePictures(await noise(4));
		expect(clear.pictures[0]).toMatchObject({ name: "img-1.png", mime: "image/png" });
		expect(clear.pictures[0].bytes.byteLength).toBeGreaterThan(2 * 1024 * 1024);
	});

	it("turns WebP into PNG for Word", async () => {
		const webp = await sharp({
			create: { width: 4, height: 4, channels: 3, background: "#336699" },
		})
			.webp()
			.toBuffer();
		const out = await preparePictures(`![w](data:image/webp;base64,${webp.toString("base64")})`);
		expect(out.pictures[0]).toMatchObject({ name: "img-1.png", mime: "image/png" });
		expect(out.pictures[0].bytes.subarray(1, 4).toString()).toBe("PNG");
	});

	it("refuses the web, SVG, junk and non-image data with messages that say what to do", async () => {
		await expect(preparePictures("![x](https://example.org/x.png)")).rejects.toThrow(
			/never fetch pictures from the web/
		);
		await expect(preparePictures("![x](//example.org/x.png)")).rejects.toThrow(/on the web/);
		const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64");
		await expect(preparePictures(`![x](data:image/svg+xml;base64,${svg})`)).rejects.toThrow(
			/not a PNG, JPEG, GIF or WebP|SVG/
		);
		const junk = Buffer.from("not an image").toString("base64");
		await expect(preparePictures(`![x](data:image/png;base64,${junk})`)).rejects.toThrow(
			/not a PNG, JPEG, GIF or WebP/
		);
		await expect(preparePictures("![x](data:text/html;base64,AAAA)")).rejects.toThrow(
			/not a PNG, JPEG, GIF or WebP/
		);
		const err = await preparePictures("![x](https://e.org/x.png)").catch((e) => e);
		expect(err).toBeInstanceOf(ExportError);
		expect(err.kind).toBe("picture");
	});

	it("limits how many and how large", async () => {
		const many = Array.from({ length: MAX_PICTURES + 1 }, (_, i) => `![p](chat-file:${i})`).join(
			"\n\n"
		);
		await expect(preparePictures(many, async () => undefined)).rejects.toMatchObject({
			kind: "too_large",
		});
		const big = Buffer.alloc(21 * 1024 * 1024, 1);
		await expect(
			preparePictures("![x](chat-file:1)", async () => ({ bytes: big }))
		).rejects.toMatchObject({ kind: "too_large" });
		const huge = "A".repeat(30 * 1024 * 1024);
		await expect(preparePictures(`![x](data:image/png;base64,${huge})`)).rejects.toMatchObject({
			kind: "too_large",
		});
	});

	it("inlines pictures back as data: URIs for the PDF converter", async () => {
		const out = await preparePictures(`![x](${PNG})`);
		expect(inlinePictures(out.markdown, out.pictures)).toBe(`![x](${PNG})`);
	});
});

describe("exportNativeDocument", () => {
	const base = { markdown: "# T\n\n$x^2$", title: "T" };

	it("makes Word through the document service with pictures as parts", async () => {
		const made = await exportNativeDocument({
			...base,
			markdown: `---\ntitle: T\n---\n# T\n\n![x](${PNG})`,
			format: "docx",
			fileStem: "memo",
		});
		expect(made).toMatchObject({ engine: "documents", notes: ["a note"] });
		const [request, images] = createDocument.mock.calls[0];
		expect(request.format).toBe("docx");
		expect(request.file_name).toBe("memo.docx");
		expect(request.spec.markdown).toBe("# T\n\n![x](img-1.png)");
		expect(images).toHaveLength(1);
		expect(images[0].name).toBe("img-1.png");
	});

	it("prints the PDF with Gotenberg when it is deployed, pictures inlined", async () => {
		isGotenbergEnabled.mockReturnValue(true);
		const made = await exportNativeDocument({
			...base,
			markdown: `# T\n\n$x^2$\n\n![x](${PNG})`,
			format: "pdf",
		});
		expect(made.engine).toBe("gotenberg");
		expect(createDocument).not.toHaveBeenCalled();
		const [html, options] = convertHtmlToPdf.mock.calls[0];
		expect(html).toContain('class="katex"');
		expect(html).toContain(`src="${PNG}"`);
		expect(options).toMatchObject({ pageNumbers: true, title: "T" });
	});

	it("falls back to the document service's PDF without Gotenberg", async () => {
		const made = await exportNativeDocument({ ...base, format: "pdf" });
		expect(made.engine).toBe("documents");
		expect(createDocument.mock.calls[0][0].format).toBe("pdf");
	});

	it("is unavailable when nothing can make the file", async () => {
		isDocumentsConfigured.mockReturnValue(false);
		await expect(exportNativeDocument({ ...base, format: "docx" })).rejects.toMatchObject({
			kind: "unavailable",
		});
	});

	it("refuses a document that is too long and a picture on the web before any conversion", async () => {
		await expect(
			exportNativeDocument({ ...base, markdown: "x".repeat(500_001), format: "docx" })
		).rejects.toMatchObject({ kind: "too_large" });
		await expect(
			exportNativeDocument({ ...base, markdown: "![x](https://e.org/x.png)", format: "pdf" })
		).rejects.toMatchObject({ kind: "picture" });
		expect(createDocument).not.toHaveBeenCalled();
		expect(convertHtmlToPdf).not.toHaveBeenCalled();
	});

	it("maps every failure to a status and a message for a person", () => {
		expect(exportFailure(new ExportError("unavailable", "x"))).toEqual({
			status: 501,
			message: "x",
		});
		expect(exportFailure(new ExportError("picture", "p"))).toEqual({ status: 422, message: "p" });
		expect(exportFailure(new ExportError("too_large", "l"))).toEqual({ status: 413, message: "l" });
		expect(exportFailure(new ConversionError("busy", "b"))?.status).toBe(502);
		expect(exportFailure(new ConversionError("rejected", "r"))?.status).toBe(422);
		expect(exportFailure(new DocumentsError("rejected", "d"))?.status).toBe(422);
		expect(exportFailure(new DocumentsError("failed", "d"))?.status).toBe(502);
		expect(exportFailure(new Error("boom"))).toBeUndefined();
	});
});
