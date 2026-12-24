import { beforeEach, describe, expect, it, vi } from "vitest";

const config = { PLAYWRIGHT_WS_ENDPOINT: "ws://renderer.test:3000" } as Record<string, string>;
vi.mock("#lib/server/config.ts", () => ({ config }));
const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
vi.mock("#lib/server/logger.ts", () => ({ logger }));
const fetchDirectDetailed = vi.fn();
const renderWithPlaywright = vi.fn();
vi.mock("./direct", () => ({
	fetchDirectDetailed,
	fetchDirect: async (u: string) => (await fetchDirectDetailed(u)).page,
}));
const probePlaywrightHealth = vi.fn();
vi.mock("./playwright", () => ({ renderWithPlaywright, probePlaywrightHealth }));

const { fetchPage, warnIfRetiredFetchBackendSet } = await import("./index");
const { FetchStatusError } = await import("./status");

const url = "https://example.test/p";
const prose = "The council met on Tuesday to discuss the new bridge and its cost. ".repeat(20);
const direct = (html: string, extra: Record<string, unknown> = {}) => {
	const page = {
		url,
		title: "T",
		content: html,
		contentType: "text/html",
		backend: "direct",
		extracted: false,
		...extra,
	};
	return { page, raw: page };
};
const rendered = {
	url,
	title: "R",
	content: "<p>rendered</p>",
	contentType: "text/html",
	backend: "playwright",
	extracted: true,
};

describe("fetchPage with a renderer deployed", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		config.PLAYWRIGHT_WS_ENDPOINT = "ws://renderer.test:3000";
		renderWithPlaywright.mockResolvedValue(rendered);
		probePlaywrightHealth.mockResolvedValue({ reachable: true });
	});

	it("uses the direct result when it is a real page", async () => {
		fetchDirectDetailed.mockResolvedValue(direct(`<p>${prose}</p>`));
		const page = await fetchPage(url);
		expect(page.backend).toBe("direct");
		expect(renderWithPlaywright).not.toHaveBeenCalled();
	});

	it("keeps a homepage of headlines on the direct path and gives the model the whole page", async () => {
		const raw = direct(
			`<ul>${Array.from({ length: 60 }, (_, i) => `<li><a href="/${i}">Headline ${i} of the day: the government announces a plan</a></li>`).join("")}</ul>`
		).page;
		// Readability kept one fragment of it.
		const page = { ...raw, content: "<p>Headline 1 of the day</p>", extracted: true };
		fetchDirectDetailed.mockResolvedValue({ page, raw });
		const result = await fetchPage(url);
		expect(result.backend).toBe("direct");
		expect(result.content).toBe(raw.content);
		expect(renderWithPlaywright).not.toHaveBeenCalled();
	});

	it("renders when the direct page is a consent notice", async () => {
		fetchDirectDetailed.mockResolvedValue(
			direct(
				`<p>${"We and our partners use cookies and tracking. Accept all or reject all, manage your preferences and consent. ".repeat(8)}</p>`
			)
		);
		expect((await fetchPage(url)).backend).toBe("playwright");
	});

	it("renders when the direct page is an empty JavaScript shell", async () => {
		fetchDirectDetailed.mockResolvedValue(
			direct(`<div id="root"></div><noscript>Enable JavaScript</noscript>`)
		);
		expect((await fetchPage(url)).backend).toBe("playwright");
	});

	it("renders when the direct fetch fails", async () => {
		fetchDirectDetailed.mockRejectedValue(new Error("That URL answered 403."));
		expect((await fetchPage(url)).backend).toBe("playwright");
	});

	it("renders when the direct fetch landed on a consent redirect", async () => {
		const consent = direct(`<p>${prose}</p>`, { url: "https://consent.google.com/ml" });
		fetchDirectDetailed.mockResolvedValue(consent);
		expect((await fetchPage(url)).backend).toBe("playwright");
	});

	it("returns a document from the direct fetch without a browser", async () => {
		const doc = {
			...direct("").page,
			contentType: "application/pdf",
			document: { bytes: new ArrayBuffer(1), mime: "application/pdf", filename: "a.pdf" },
		};
		fetchDirectDetailed.mockResolvedValue({ page: doc, raw: doc });
		expect((await fetchPage(url)).document).toBeDefined();
		expect(renderWithPlaywright).not.toHaveBeenCalled();
	});

	it("goes straight to the browser with render, without a direct attempt", async () => {
		const page = await fetchPage(url, { render: true });
		expect(page.backend).toBe("playwright");
		expect(fetchDirectDetailed).not.toHaveBeenCalled();
	});

	it("falls back to a thin direct page when the renderer fails", async () => {
		fetchDirectDetailed.mockResolvedValue(direct("<p>short</p>"));
		renderWithPlaywright.mockRejectedValue(new Error("down"));
		expect((await fetchPage(url)).backend).toBe("direct");
	});

	it("throws when both fail", async () => {
		fetchDirectDetailed.mockRejectedValue(new Error("403"));
		renderWithPlaywright.mockRejectedValue(new Error("down"));
		await expect(fetchPage(url)).rejects.toThrow("down");
	});

	it("renders a thin page and a blocked fetch, never a good page (the rule)", async () => {
		fetchDirectDetailed.mockResolvedValue(direct(`<p>${prose}</p>`));
		expect((await fetchPage(url)).backend).toBe("direct");
		fetchDirectDetailed.mockResolvedValue(direct("<p>short</p>"));
		expect((await fetchPage(url)).backend).toBe("playwright");
		fetchDirectDetailed.mockRejectedValue(new Error("That URL answered 429."));
		expect((await fetchPage(url)).backend).toBe("playwright");
		expect(renderWithPlaywright).toHaveBeenCalledTimes(2);
	});

	it("does not render JSON or plain text, however short", async () => {
		fetchDirectDetailed.mockResolvedValue(direct('{"a":1}', { contentType: "application/json" }));
		expect((await fetchPage(url)).backend).toBe("direct");
		expect(renderWithPlaywright).not.toHaveBeenCalled();
	});

	it("skips the renderer when its probe says it is down: the thin direct page comes back", async () => {
		probePlaywrightHealth.mockResolvedValue({ reachable: false, reason: "timed out" });
		fetchDirectDetailed.mockResolvedValue(direct("<p>short</p>"));
		expect((await fetchPage(url)).backend).toBe("direct");
		expect(renderWithPlaywright).not.toHaveBeenCalled();
	});

	it("skips the renderer when its probe says it is down: the site's own error comes back", async () => {
		probePlaywrightHealth.mockResolvedValue({ reachable: false });
		fetchDirectDetailed.mockRejectedValue(new Error("That URL answered 503."));
		await expect(fetchPage(url)).rejects.toThrow("503");
		expect(renderWithPlaywright).not.toHaveBeenCalled();
	});

	it("does not probe when the direct page is good", async () => {
		fetchDirectDetailed.mockResolvedValue(direct(`<p>${prose}</p>`));
		await fetchPage(url);
		expect(probePlaywrightHealth).not.toHaveBeenCalled();
	});
});

describe("fetchPage with directOnly", () => {
	it("makes one plain request, with no browser and no other spelling of the address", async () => {
		config.PLAYWRIGHT_WS_ENDPOINT = "ws://renderer";
		vi.resetAllMocks();
		fetchDirectDetailed.mockRejectedValue(new FetchStatusError(403));
		await expect(fetchPage("https://a.test/x", { directOnly: true })).rejects.toThrow("403");
		expect(fetchDirectDetailed).toHaveBeenCalledTimes(1);
		expect(renderWithPlaywright).not.toHaveBeenCalled();
	});
});

describe("fetchPage with no renderer deployed", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		config.PLAYWRIGHT_WS_ENDPOINT = "";
	});

	it.each(["", "   ", undefined as unknown as string])(
		"never renders (endpoint %j), render option or not",
		async (endpoint) => {
			config.PLAYWRIGHT_WS_ENDPOINT = endpoint;
			fetchDirectDetailed.mockResolvedValue(direct("<p>short</p>"));
			expect((await fetchPage(url)).backend).toBe("direct");
			expect((await fetchPage(url, { render: true })).backend).toBe("direct");
			expect(renderWithPlaywright).not.toHaveBeenCalled();
			expect(probePlaywrightHealth).not.toHaveBeenCalled();
		}
	);

	it("a failed direct fetch is the answer, not a renderer error", async () => {
		fetchDirectDetailed.mockRejectedValue(new Error("That URL answered 403."));
		await expect(fetchPage(url)).rejects.toThrow("403");
		expect(renderWithPlaywright).not.toHaveBeenCalled();
	});
});

describe("the retired FETCH_BACKEND key", () => {
	beforeEach(() => vi.resetAllMocks());

	it("warns once, by name only, when it is still set", () => {
		config.FETCH_BACKEND = "pystino";
		warnIfRetiredFetchBackendSet();
		delete config.FETCH_BACKEND;
		expect(logger.warn).toHaveBeenCalledTimes(1);
		const message = String(logger.warn.mock.calls[0][0]);
		expect(message).toContain("FETCH_BACKEND is no longer read");
		expect(message).not.toContain("pystino");
	});

	it("is silent when it is unset or blank", () => {
		config.FETCH_BACKEND = "  ";
		warnIfRetiredFetchBackendSet();
		delete config.FETCH_BACKEND;
		warnIfRetiredFetchBackendSet();
		expect(logger.warn).not.toHaveBeenCalled();
	});
});
