import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

const contentFetch = vi.fn();
vi.mock("#lib/server/urlSafety.ts", () => ({
	contentFetch,
	isValidUrl: (u: string) => u.startsWith("https://"),
}));
vi.mock("#lib/server/files/extractDocument.ts", async () => {
	// The real allowlist helpers, without the gateway and database the module pulls in.
	return {
		documentMime: (m: string) => m,
		isExtractableDocument: (m: string) => m === "application/pdf",
	};
});

const { fetchDirect } = await import("./direct");
const { MAX_BYTES } = await import("./bytes");

function respond(body: string, contentType: string, url = "https://x.test/f") {
	const response = new Response(body, { headers: { "content-type": contentType } });
	Object.defineProperty(response, "url", { value: url });
	contentFetch.mockResolvedValue(response);
}

describe("direct fetch headers", () => {
	beforeEach(() => vi.resetAllMocks());

	it("sends an Accept-Language header, which some servers require", async () => {
		respond("<html><body>ok</body></html>", "text/html");
		await fetchDirect("https://x.test/f");
		const headers = contentFetch.mock.calls[0][1].headers;
		expect(headers["accept-language"]).toBe("en-US,en;q=0.9");
		expect(headers["user-agent"]).toBe("Cerea-Chat-Fetcher/1.0");
	});
});

const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } })
	.png()
	.toBuffer();

describe("direct fetch of pictures", () => {
	beforeEach(() => vi.resetAllMocks());

	const respondBytes = (bytes: Uint8Array<ArrayBuffer>, contentType: string) =>
		contentFetch.mockResolvedValue(
			new Response(bytes, { headers: { "content-type": contentType } })
		);

	it("hands a picture back as bytes, whatever type the server names", async () => {
		respondBytes(new Uint8Array(png), "application/octet-stream");
		const page = await fetchDirect("https://x.test/a.jpg");
		expect(page.picture).toMatchObject({ mime: "image/png", ext: "png" });
		expect(Buffer.from(page.picture?.bytes ?? new ArrayBuffer(0)).equals(png)).toBe(true);
		expect(page.content).toBe("");
	});

	it("refuses a picture over the size limit instead of keeping a part of it", async () => {
		const big = new Uint8Array(MAX_BYTES + 1);
		big.set(png);
		respondBytes(big, "image/png");
		await expect(fetchDirect("https://x.test/a.png")).rejects.toThrow("larger than 10 MB");
	});

	it("reads an SVG as the text it is, and an error page named .jpg as a page", async () => {
		respond("<svg xmlns='http://www.w3.org/2000/svg'><text>hi</text></svg>", "image/svg+xml");
		expect((await fetchDirect("https://x.test/a.svg")).picture).toBeUndefined();
		respond("<html><body>Not found here</body></html>", "image/jpeg");
		expect((await fetchDirect("https://x.test/a.jpg")).content).toContain("Not found here");
	});
});

describe("direct fetch of documents", () => {
	beforeEach(() => vi.resetAllMocks());

	it("returns a PDF as a document with its bytes, not as text", async () => {
		respond("%PDF-1.7\n\u0000\u0001binary", "application/pdf", "https://x.test/pdf/1");
		const page = await fetchDirect("https://x.test/pdf/1");
		expect(page.document).toMatchObject({ mime: "application/pdf", filename: "1.pdf" });
		expect(page.content).toBe("");
	});

	it("recognises a PDF served as application/octet-stream by its bytes", async () => {
		respond("%PDF-1.4\nrest", "application/octet-stream", "https://x.test/download?id=3");
		const page = await fetchDirect("https://x.test/download?id=3");
		expect(page.document?.mime).toBe("application/pdf");
	});

	it("reads an HTML page mislabelled as a PDF as the page it is", async () => {
		respond("<html><title>Oops</title><body>not found</body></html>", "application/pdf");
		const page = await fetchDirect("https://x.test/f");
		expect(page.document).toBeUndefined();
		expect(page.title).toBe("Oops");
	});

	it("still reads an ordinary page as text", async () => {
		respond("<html><title>Hi</title></html>", "text/html; charset=utf-8");
		const page = await fetchDirect("https://x.test/f");
		expect(page).toMatchObject({ title: "Hi", content: "<html><title>Hi</title></html>" });
	});
});

describe("direct fetch of an article page", () => {
	beforeEach(() => vi.resetAllMocks());

	const arxivLike = `<!DOCTYPE html><html><head><title>A Paper</title></head><body>
<nav><ul><li><a href="/">arXiv home</a></li><li><a href="/login">Login to the site</a></li><li><a href="/help">Help pages</a></li></ul></nav>
<header><div class="banner">Skip to main content. Support our donors.</div></header>
<article class="ltx_document"><h1>A Paper</h1>
<section><h2>1 Introduction</h2><p>${"We study the problem of reading long documents carefully. ".repeat(12)}</p></section>
<section><h2>2 Method</h2><p>${"Our method proceeds in three stages, each described below. ".repeat(12)}</p></section>
<section><h2>3 Results</h2><p>${"The results show a consistent improvement across tasks. ".repeat(12)}</p></section>
</article>
<footer><p>Copyright and privacy policy, contact us</p></footer></body></html>`;

	it("keeps the article's sections and drops the navigation", async () => {
		respond(arxivLike, "text/html");
		const { readablePageText } = await import("../textGeneration/builtinTools/webFetchTool");
		const page = await fetchDirect("https://x.test/f");
		expect(page.extracted).toBe(true);
		const text = readablePageText(page.content);
		expect(text).toContain("1 Introduction");
		expect(text).toContain("2 Method");
		expect(text).toContain("3 Results");
		expect(text).not.toContain("Login to the site");
		expect(text).not.toContain("privacy policy");
	});

	it("falls back to the whole page when there is no article to find", async () => {
		respond("<html><body></body></html>", "text/html");
		const page = await fetchDirect("https://x.test/f");
		expect(page.content).toBe("<html><body></body></html>");
		expect(page.extracted).toBe(false);
	});
});
