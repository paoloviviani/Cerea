import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	rendererConfigured: vi.fn(() => false),
	fetchPage: vi.fn(),
	contentFetch: vi.fn(),
	isValidUrl: vi.fn((u: string) => u.startsWith("https://") && !u.includes("internal")),
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("#lib/server/urlSafety.ts", () => ({
	contentFetch: h.contentFetch,
	isValidUrl: h.isValidUrl,
}));
vi.mock("#lib/server/fetching/index.ts", () => ({
	rendererConfigured: h.rendererConfigured,
	fetchPage: h.fetchPage,
}));

const { GET } = await import("./+server");

const target = "https://example.test/page";
const call = (url = target) =>
	GET({ url: new URL(`https://cerea.test/api/fetch-url?url=${encodeURIComponent(url)}`) } as never);
const upstream = (body: string, type: string) =>
	new Response(body, { status: 200, headers: { "content-type": type } });

describe("GET /api/fetch-url", () => {
	beforeEach(() => {
		h.rendererConfigured.mockReset().mockReturnValue(false);
		h.fetchPage.mockReset();
		h.contentFetch.mockReset();
	});

	it("streams the HTML as sent when no renderer is configured, and never calls fetchPage", async () => {
		h.contentFetch.mockResolvedValue(upstream("<p>raw</p>", "text/html"));
		const res = await call();
		expect(await res.text()).toBe("<p>raw</p>");
		expect(h.fetchPage).not.toHaveBeenCalled();
	});

	it("sends HTML through fetchPage, the same rule as web_fetch, when a renderer is configured", async () => {
		h.rendererConfigured.mockReturnValue(true);
		h.contentFetch.mockResolvedValue(upstream("<div id=root></div>", "text/html"));
		h.fetchPage.mockResolvedValue({ content: "rendered text", backend: "playwright" });
		const res = await call();
		expect(await res.text()).toBe("rendered text");
		expect(res.headers.get("X-Fetch-Backend")).toBe("playwright");
		expect(h.fetchPage).toHaveBeenCalledWith(target);
	});

	it("serves the raw bytes when rendering fails", async () => {
		h.rendererConfigured.mockReturnValue(true);
		h.contentFetch.mockResolvedValue(upstream("<p>raw</p>", "text/html"));
		h.fetchPage.mockRejectedValue(new Error("renderer down"));
		expect(await (await call()).text()).toBe("<p>raw</p>");
	});

	it("never renders a non-HTML response, renderer or not", async () => {
		h.rendererConfigured.mockReturnValue(true);
		h.contentFetch.mockResolvedValue(upstream("%PDF-1.7", "application/pdf"));
		const res = await call();
		expect(await res.text()).toBe("%PDF-1.7");
		expect(h.fetchPage).not.toHaveBeenCalled();
	});

	it("refuses an unsafe address before any request, and an unsafe redirect hop", async () => {
		await expect(call("https://internal.test/x")).rejects.toMatchObject({ status: 400 });
		expect(h.contentFetch).not.toHaveBeenCalled();
		h.contentFetch.mockResolvedValue(
			new Response(null, { status: 302, headers: { location: "https://internal.test/y" } })
		);
		await expect(call()).rejects.toMatchObject({ status: 403 });
		expect(h.fetchPage).not.toHaveBeenCalled();
	});
});
