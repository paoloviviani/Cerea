/**
 * The gateway catalogue declares which thinking levels a model accepts
 * (`reasoning_efforts`, C280). Pystino 0.37.0 sends no such field, and a model
 * nobody declared for sends null; both must parse and mean "unknown". Alone in
 * its file for the same reason `models.display-name.spec.ts` is: `models.ts`
 * builds the catalogue at module scope.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

const BASE_URL = "http://reasoning-efforts-models.test.invalid/v1";

vi.mock("$env/dynamic/public", () => ({ env: { PUBLIC_ORIGIN: "https://vitest.invalid" } }));
vi.mock("$env/dynamic/private", () => ({
	env: {
		MONGODB_URL: process.env.TEST_MONGODB_URL,
		OPENAI_BASE_URL: BASE_URL,
		OPENAI_API_KEY: "not-used",
	},
}));

let built: Awaited<typeof import("./models")>["models"];

beforeAll(async () => {
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === `${BASE_URL}/models`) {
			return new Response(
				JSON.stringify({
					object: "list",
					data: [
						{
							id: "spark/qwen4",
							kind: "chat",
							supported_features: ["reasoning"],
							// Out of order, repeated, in capitals, with a word nobody knows.
							reasoning_efforts: ["xhigh", "high", "LOW", "off", "high", "turbo"],
							default_reasoning_effort: "high",
						},
						{
							id: "spark/null",
							kind: "chat",
							reasoning_efforts: null,
							default_reasoning_effort: null,
						},
						{ id: "spark/absent", kind: "chat" },
						{ id: "spark/empty", kind: "chat", reasoning_efforts: [] },
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } }
			);
		}
		return realFetch(input, init);
	}) as typeof fetch;
	try {
		built = (await import("./models")).models;
	} finally {
		globalThis.fetch = realFetch;
	}
});

describe("buildModels and the declared thinking levels", () => {
	it("keeps what the catalogue declares, cleaned and lowest first", () => {
		const model = built.find((m) => m.id === "spark/qwen4");
		expect(model?.reasoningEfforts).toEqual(["off", "low", "high", "xhigh"]);
		expect(model?.defaultReasoningEffort).toBe("high");
	});

	it("reads null, absent and empty as unknown", () => {
		for (const id of ["spark/null", "spark/absent", "spark/empty"]) {
			const model = built.find((m) => m.id === id);
			expect(model, id).toBeDefined();
			expect(model?.reasoningEfforts, id).toBeUndefined();
			expect(model?.defaultReasoningEffort, id).toBeUndefined();
		}
	});
});
