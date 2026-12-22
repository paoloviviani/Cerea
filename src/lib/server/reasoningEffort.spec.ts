import { beforeEach, describe, it, expect } from "vitest";
import OpenAI from "openai";

import {
	effectiveReasoningEffort,
	forgetLearnedEfforts,
	guardReasoningEffort,
	learnEfforts,
	learnedEfforts,
	levelToSend,
} from "./reasoningEffort";

describe("effectiveReasoningEffort", () => {
	const settings = { reasoningEffortOverrides: { "org/m": "medium" as const } };

	it("uses the conversation's own effort over the user's default", () => {
		expect(effectiveReasoningEffort({ reasoningEffort: "low" }, settings, "org/m")).toBe("low");
	});

	it("falls back to the user's per-model default, then to none", () => {
		expect(effectiveReasoningEffort({}, settings, "org/m")).toBe("medium");
		expect(effectiveReasoningEffort({}, settings, "org/other")).toBeUndefined();
		expect(effectiveReasoningEffort({}, null, "org/m")).toBeUndefined();
	});
});

const QWEN4 = {
	reasoningEfforts: ["off", "low", "high", "xhigh"],
	// What a mistaken operator default would apply to every call that names none.
	defaultReasoningEffort: "medium",
};

describe("levelToSend", () => {
	beforeEach(forgetLearnedEfforts);

	it("maps a chosen level the model does not take", () => {
		expect(levelToSend("medium", "m", QWEN4)).toBe("high");
		expect(levelToSend("high", "m", QWEN4)).toBe("high");
	});
	it("changes nothing for a model with no declared levels", () => {
		expect(levelToSend("medium", "m", {})).toBe("medium");
		expect(levelToSend("medium", "m", undefined)).toBe("medium");
	});
	it("sends nothing when nothing was chosen, unless the gateway default would be refused", () => {
		expect(
			levelToSend(undefined, "m", {
				reasoningEfforts: ["low", "medium"],
				defaultReasoningEffort: "medium",
			})
		).toBeUndefined();
		expect(levelToSend(undefined, "m", { defaultReasoningEffort: "medium" })).toBeUndefined();
		expect(levelToSend(undefined, "m", QWEN4)).toBe("high");
	});
	it("trusts what a provider said over the catalogue", () => {
		const catalogue = { reasoningEfforts: ["low", "medium", "high"] };
		expect(levelToSend("medium", "m", catalogue)).toBe("medium");
		learnEfforts("m", ["off", "low", "high"]);
		expect(levelToSend("medium", "m", catalogue)).toBe("high");
	});
});

describe("guardReasoningEffort on the wire", () => {
	beforeEach(forgetLearnedEfforts);

	const sent: Record<string, unknown>[] = [];
	function client(
		reply: () => Response = () =>
			new Response(JSON.stringify({ choices: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})
	) {
		sent.length = 0;
		const inner = async (_url: RequestInfo | URL, init?: RequestInit) => {
			sent.push(JSON.parse(String(init?.body)));
			return reply();
		};
		return new OpenAI({
			apiKey: "k",
			baseURL: "http://gw.test.invalid/v1",
			maxRetries: 0,
			fetch: guardReasoningEffort(inner, async (id) => (id === "spark/qwen4" ? QWEN4 : undefined)),
		});
	}
	const call = (openai: OpenAI, extra: Record<string, unknown> = {}, model = "spark/qwen4") =>
		openai.chat.completions.create({
			model,
			messages: [{ role: "user", content: "hi" }],
			...extra,
		} as never);

	it("maps the main turn's level", async () => {
		await call(client(), { reasoning_effort: "medium" });
		expect(sent[0].reasoning_effort).toBe("high");
	});

	it("learns Mistral 5 Nano's levels from its 'should be one of' refusal", async () => {
		const refusal = () =>
			new Response(
				JSON.stringify({
					error: {
						message: "reasoning_effort should be one of ['low', 'high', 'max'].",
						type: "BadRequestError",
						param: null,
						code: 400,
					},
				}),
				{ status: 400, headers: { "content-type": "application/json" } }
			);
		await expect(
			call(client(refusal), { reasoning_effort: "medium" }, "mistral/nano")
		).rejects.toThrow(/reasoning_effort/);
		expect(learnedEfforts("mistral/nano")).toEqual(["low", "high", "max"]);
		const ok = client();
		await call(ok, { reasoning_effort: "medium" }, "mistral/nano");
		expect(sent[0].reasoning_effort).toBe("high");
	});

	it("covers a sub-agent or side call that carries no level of its own", async () => {
		// A delegate or browse sub-agent on another model sends `{ model }` and nothing else;
		// the gateway would then apply its default, which this model refuses.
		await call(client());
		expect(sent[0].reasoning_effort).toBe("high");
	});

	it("leaves a model it knows nothing about alone", async () => {
		await call(client(), { reasoning_effort: "medium" }, "other/model");
		expect(sent[0].reasoning_effort).toBe("medium");
		await call(client(), {}, "other/model");
		expect("reasoning_effort" in sent[0]).toBe(false);
	});

	it("leaves a reasoning object alone: that is its own choice", async () => {
		await call(client(), { reasoning: { effort: "medium" } });
		expect(sent[0].reasoning).toEqual({ effort: "medium" });
		expect("reasoning_effort" in sent[0]).toBe(false);
	});

	it("learns what a provider says it takes, so the next request goes out right", async () => {
		const refusal = () =>
			new Response(
				JSON.stringify({
					error: {
						message: 'unsupported Qwen4 reasoning_effort "medium"; expected high, low, or off',
					},
				}),
				{ status: 400, headers: { "content-type": "application/json" } }
			);
		// Catalogue knows nothing about this model, as with vLLM today.
		const openai = client(refusal);
		await expect(call(openai, { reasoning_effort: "medium" }, "other/model")).rejects.toThrow(
			/reasoning_effort/
		);
		expect(learnedEfforts("other/model")).toEqual(["off", "low", "high"]);
		const ok = client();
		await call(ok, { reasoning_effort: "medium" }, "other/model");
		expect(sent[0].reasoning_effort).toBe("high");
	});
});
