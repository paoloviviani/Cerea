import { describe, expect, it, vi, beforeEach } from "vitest";

const gatewayPostMock: ReturnType<typeof vi.fn> = vi.fn();

vi.mock("$lib/server/gatewayServer", () => {
	class GatewayCallFailed extends Error {
		constructor(
			readonly status: number,
			message: string,
			readonly code?: string
		) {
			super(message);
			this.name = "GatewayCallFailed";
		}
	}
	return {
		GatewayCallFailed,
		gateway: { get: vi.fn(), post: gatewayPostMock, del: vi.fn() },
	};
});

vi.mock("$lib/server/config", () => ({
	config: { OPENAI_BASE_URL: "https://gateway.example/v1" },
}));

const {
	createGatewaySearchBuiltins,
	findSearchModelIds,
	forgetSearchGatewayCapabilities,
	WEB_SEARCH_TOOL_NAME,
} = await import("./gatewaySearchTool");
type BuiltinTool = import("./types").BuiltinTool;

const CTX = { uuid: "call-1" } as Parameters<BuiltinTool["execute"]>[1];

const searchAnswer = {
	results: [
		{ title: "First", url: "https://example.org/1", snippet: "One." },
		{ title: "Second", url: "https://example.org/2", snippet: "Two." },
	],
	backend: "exa",
};

const builtins = () =>
	createGatewaySearchBuiltins({
		token: "bearer-token",
		searchModelIds: ["exa"],
		allowedFetchUrls: new Set<string>(),
	});

beforeEach(() => {
	forgetSearchGatewayCapabilities();
	gatewayPostMock.mockReset();
	gatewayPostMock.mockResolvedValue(searchAnswer);
});

describe("createGatewaySearchBuiltins", () => {
	it("withholds the tool when no search backend is granted", () => {
		expect(createGatewaySearchBuiltins({ token: "bearer-token", searchModelIds: [] })).toEqual([]);
	});

	it("sends one unified shape to the unified route, never a vendor dialect", async () => {
		const [tool] = builtins() as BuiltinTool[];
		expect(tool.name).toBe(WEB_SEARCH_TOOL_NAME);

		const parameters = tool.definition.function.parameters as {
			properties: Record<string, unknown>;
		};
		// No backend enum, no depth: the group policy picks the backend and
		// the vendor always runs its default depth.
		expect(Object.keys(parameters.properties).sort()).toEqual([
			"exclude_domains",
			"freshness",
			"include_domains",
			"include_text",
			"language",
			"max_results",
			"query",
		]);
		expect(Object.keys(parameters.properties)).not.toContain("vendor");

		const outcome = await tool.execute({ query: "european cloud providers", max_results: 7 }, CTX);
		expect(gatewayPostMock).toHaveBeenCalledWith("bearer-token", "search", {
			query: "european cloud providers",
			max_results: 7,
		});
		expect(outcome).toEqual({
			resultText:
				"1. First\nhttps://example.org/1\nOne.\n\n" +
				"2. Second\nhttps://example.org/2\nTwo.\n\n" +
				"(2 results via exa)",
		});
	});

	it("names the administrator's chosen backend to the gateway, and only then", async () => {
		const [named] = createGatewaySearchBuiltins({
			token: "bearer-token",
			searchModelIds: ["exa", "linkup"],
			backend: "linkup",
		}) as BuiltinTool[];
		await named.execute({ query: "x" }, CTX);
		expect(gatewayPostMock).toHaveBeenLastCalledWith("bearer-token", "search", {
			query: "x",
			max_results: 5,
			backend: "linkup",
		});

		const [policy] = builtins() as BuiltinTool[];
		await policy.execute({ query: "x" }, CTX);
		expect(gatewayPostMock).toHaveBeenLastCalledWith("bearer-token", "search", {
			query: "x",
			max_results: 5,
		});
	});

	it("drops results without a usable URL and names untitled ones", async () => {
		gatewayPostMock.mockResolvedValue({
			results: [
				{ title: "Kept", url: "https://example.org/kept", snippet: "Yes." },
				{ title: "Nowhere", snippet: "No URL." },
				{ url: "https://example.org/untitled" },
			],
			backend: "linkup",
		});
		const [tool] = builtins() as BuiltinTool[];

		const outcome = await tool.execute({ query: "anything" }, CTX);
		expect(outcome).toEqual({
			resultText:
				"1. Kept\nhttps://example.org/kept\nYes.\n\n" +
				"2. untitled\nhttps://example.org/untitled\n\n" +
				"(2 results via linkup)",
		});
	});

	it("refuses an empty query and a missing credential without calling", async () => {
		const [tool] = builtins() as BuiltinTool[];
		expect(await tool.execute({ query: "   " }, CTX)).toEqual({
			error: "The search needs a query.",
		});
		expect(gatewayPostMock).not.toHaveBeenCalled();

		const [noToken] = createGatewaySearchBuiltins({
			searchModelIds: ["exa"],
		}) as BuiltinTool[];
		expect(await noToken.execute({ query: "anything" }, CTX)).toEqual({
			error: "No search credential for this session.",
		});
	});

	it("turns a gateway failure into a model-readable error", async () => {
		const { GatewayCallFailed } = await import("$lib/server/gatewayServer");
		gatewayPostMock.mockRejectedValue(
			new GatewayCallFailed(404, "No search provider is configured.")
		);
		const [tool] = builtins() as BuiltinTool[];

		expect(await tool.execute({ query: "anything" }, CTX)).toEqual({
			error: "Search failed: No search provider is configured.",
		});
	});

	it("registers result URLs as later fetch targets", async () => {
		const allowedFetchUrls = new Set<string>();
		const [tool] = createGatewaySearchBuiltins({
			token: "bearer-token",
			searchModelIds: ["exa"],
			allowedFetchUrls,
		}) as BuiltinTool[];

		await tool.execute({ query: "anything" }, CTX);
		expect(allowedFetchUrls).toEqual(new Set(["https://example.org/1", "https://example.org/2"]));
	});
});

describe("unified search options", () => {
	const GatewayFailed = async () => (await import("$lib/server/gatewayServer")).GatewayCallFailed;
	const asked = {
		query: "x",
		include_text: true,
		freshness: "week",
		language: "fr",
		include_domains: ["europa.eu", " "],
		exclude_domains: ["spam.example"],
	};

	it("sends the options only when the model asked, and drops invalid values", async () => {
		const [tool] = builtins() as BuiltinTool[];
		await tool.execute(
			{ query: "x", freshness: "decade", include_text: "yes", include_domains: [] },
			CTX
		);
		expect(gatewayPostMock).toHaveBeenLastCalledWith("bearer-token", "search", {
			query: "x",
			max_results: 5,
		});
		await tool.execute(asked, CTX);
		expect(gatewayPostMock).toHaveBeenLastCalledWith("bearer-token", "search", {
			query: "x",
			max_results: 5,
			include_text: true,
			freshness: "week",
			language: "fr",
			include_domains: ["europa.eu"],
			exclude_domains: ["spam.example"],
		});
	});

	it("falls back once on an old gateway's unknown-field 400, then stops sending them", async () => {
		const Failed = await GatewayFailed();
		gatewayPostMock.mockRejectedValueOnce(
			new Failed(400, "freshness: Extra inputs are not permitted", "invalid_request")
		);
		const [tool] = builtins() as BuiltinTool[];
		const first = (await tool.execute(asked, CTX)) as { resultText: string };
		expect(gatewayPostMock).toHaveBeenCalledTimes(2);
		expect(gatewayPostMock).toHaveBeenLastCalledWith("bearer-token", "search", {
			query: "x",
			max_results: 5,
		});
		expect(first.resultText).toContain("(2 results via exa)");
		expect(first.resultText).toContain("does not support include_text, freshness, language");

		await tool.execute(asked, CTX);
		expect(gatewayPostMock).toHaveBeenCalledTimes(3);
		expect(gatewayPostMock).toHaveBeenLastCalledWith("bearer-token", "search", {
			query: "x",
			max_results: 5,
		});
	});

	it("does not fall back on other 400s", async () => {
		const Failed = await GatewayFailed();
		gatewayPostMock.mockRejectedValue(new Failed(400, "max_results: too big", "invalid_request"));
		const [tool] = builtins() as BuiltinTool[];
		expect(await tool.execute(asked, CTX)).toEqual({
			error: "Search failed: max_results: too big",
		});
		expect(gatewayPostMock).toHaveBeenCalledTimes(1);
	});

	it("shows published date and page text, tolerates nulls, and surfaces warnings", async () => {
		gatewayPostMock.mockResolvedValue({
			results: [
				{
					title: "Dated",
					url: "https://example.org/d",
					snippet: null,
					text: "Full page.",
					published_at: "2026-11-02T00:00:00.000Z",
					score: null,
				},
				{ title: null, url: "https://example.org/n", snippet: "S", text: null, published_at: null },
			],
			model: null,
			backend: "exa",
			usage: { requests: 1, text_results: null },
			warnings: ["language is not supported by exa; ignored", null, 3],
			vendor: null,
		});
		const [tool] = builtins() as BuiltinTool[];
		const out = (await tool.execute(asked, CTX)) as { resultText: string };
		expect(out.resultText).toBe(
			"1. Dated\nhttps://example.org/d\nPublished: 2026-11-02\nPage text:\nFull page.\n\n" +
				"2. untitled\nhttps://example.org/n\nS\n\n(2 results via exa)\n\n" +
				"Notes: language is not supported by exa; ignored"
		);
	});

	it("maps each backend error code to a clear, non-leaking result", async () => {
		const Failed = await GatewayFailed();
		const cases: [number, string, RegExp][] = [
			[402, "payment_required", /account needs funding.*administrator/],
			[429, "backend_rate_limited", /rate limiting.*later/],
			[502, "backend_credentials_rejected", /rejected.*administrator/],
			[502, "backend_error", /returned an error/],
			[400, "search_request_rejected", /invalid \(bad freshness for this backend\)/],
		];
		const [tool] = builtins() as BuiltinTool[];
		for (const [status, code, expected] of cases) {
			gatewayPostMock.mockReset();
			gatewayPostMock.mockRejectedValue(
				new Failed(
					status,
					code === "search_request_rejected"
						? "bad freshness for this backend"
						: "x402 challenge acct_SECRET pay 0xabc",
					code
				)
			);
			const out = (await tool.execute({ query: "x" }, CTX)) as { error: string };
			expect(out.error, code).toMatch(expected);
			expect(out.error, code).not.toMatch(/SECRET|x402|0xabc/);
			expect(gatewayPostMock, code).toHaveBeenCalledTimes(1);
		}
	});
});

describe("findSearchModelIds", () => {
	it("keeps only kind search backends", async () => {
		const fetchMock = vi.fn(async () =>
			Response.json({
				data: [
					{ id: "exa", kind: "search" },
					{ id: "gpt-x", kind: "chat" },
					{ id: 42, kind: "search" },
				],
			})
		);
		vi.stubGlobal("fetch", fetchMock);

		expect(await findSearchModelIds("bearer-token")).toEqual(["exa"]);
		vi.unstubAllGlobals();
	});

	it("yields none when the gateway cannot be asked", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("down");
			})
		);
		expect(await findSearchModelIds("bearer-token")).toEqual([]);
		vi.unstubAllGlobals();
	});
});
