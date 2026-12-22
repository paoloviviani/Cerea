import { describe, expect, it } from "vitest";
import {
	DEFAULT_EFFORT_LEVELS,
	menuEfforts,
	nearestEffort,
	normaliseEfforts,
	parseEffortRefusal,
	type ReasoningEffort,
} from "./reasoningEfforts";

const QWEN4: ReasoningEffort[] = ["off", "low", "high", "xhigh"];

describe("nearestEffort", () => {
	// [chosen, supported, expected]; the table is the rule.
	const table: [ReasoningEffort, ReasoningEffort[] | undefined, ReasoningEffort | undefined][] = [
		// What the owner hit: medium on a model with off, low, high, xhigh.
		["medium", QWEN4, "high"],
		["low", QWEN4, "low"],
		["high", QWEN4, "high"],
		["xhigh", QWEN4, "xhigh"],
		["off", QWEN4, "off"],
		// medium with only one neighbour present
		["medium", ["low", "xhigh"], "low"],
		["medium", ["high", "xhigh"], "high"],
		["medium", ["low"], "low"],
		// xhigh and max come down to the highest there is
		["xhigh", ["low", "high"], "high"],
		["max", ["low", "high"], "high"],
		["max", ["low", "medium"], "medium"],
		["minimal", ["low", "high"], "low"],
		// off is only sent when the model has it; otherwise the lowest that thinks
		["off", ["low", "high"], "low"],
		["off", ["medium", "high"], "medium"],
		// off and none are one level, in the model's spelling
		["off", ["none", "low"], "none"],
		["none", ["off", "low"], "off"],
		// a model that only switches thinking off has nothing to map a level to
		["high", ["off"], undefined],
		// unknown support changes nothing
		["medium", undefined, "medium"],
		["medium", [], "medium"],
	];
	it.each(table)("%s on %j goes out as %s", (chosen, supported, expected) => {
		expect(nearestEffort(chosen, supported)).toBe(expected);
	});

	it("never returns a level the model does not accept", () => {
		const all: ReasoningEffort[] = [
			"off",
			"none",
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		];
		const sets: ReasoningEffort[][] = [
			QWEN4,
			["low", "high"],
			["medium"],
			["minimal", "max"],
			["none", "high"],
		];
		for (const set of sets) {
			for (const chosen of all) {
				const out = nearestEffort(chosen, set);
				if (out !== undefined) expect(set).toContain(out);
			}
		}
	});
});

describe("normaliseEfforts", () => {
	it("keeps known words, lowest first, without repeats", () => {
		expect(normaliseEfforts(["xhigh", " High ", "low", "off", "high", "turbo"])).toEqual([
			"off",
			"low",
			"high",
			"xhigh",
		]);
	});
	it("takes null, undefined, empty and all-unknown as unknown", () => {
		expect(normaliseEfforts(null)).toBeUndefined();
		expect(normaliseEfforts(undefined)).toBeUndefined();
		expect(normaliseEfforts([])).toBeUndefined();
		expect(normaliseEfforts(["turbo"])).toBeUndefined();
	});
});

describe("menuEfforts", () => {
	it("lists the declared levels, with off and extra high when the model has them", () => {
		expect(menuEfforts(["off", "low", "high", "xhigh"])).toEqual(QWEN4);
	});
	it("keeps today's three when nothing is declared", () => {
		expect(menuEfforts(undefined)).toEqual(DEFAULT_EFFORT_LEVELS);
		expect(menuEfforts(null)).toEqual(["low", "medium", "high"]);
	});
	it("prefers what the provider said over the catalogue", () => {
		expect(menuEfforts(["low", "medium", "high"], ["off", "low", "high"])).toEqual([
			"off",
			"low",
			"high",
		]);
	});
});

describe("parseEffortRefusal", () => {
	it("reads the vLLM message from the report", () => {
		expect(
			parseEffortRefusal(
				'400 unsupported Qwen4 reasoning_effort "medium"; expected xhigh, high, low, or off'
			)
		).toEqual({ rejected: "medium", expected: ["off", "low", "high", "xhigh"] });
	});
	it("reads an OpenAI-style message", () => {
		expect(
			parseEffortRefusal(
				"400 Invalid value for reasoning_effort: 'extreme'. Supported values are: 'low', 'medium', and 'high'."
			)
		).toEqual({ rejected: undefined, expected: ["low", "medium", "high"] });
	});
	it("reads Mistral 5 Nano's vLLM body as the server guard sees it", () => {
		expect(
			parseEffortRefusal(
				`{"error":{"message":"reasoning_effort should be one of ['low', 'high', 'max'].","type":"BadRequestError","param":null,"code":400}}`
			)
		).toEqual({ rejected: undefined, expected: ["low", "high", "max"] });
	});
	it("reads Mistral 5 Nano's message as the SDK reports it", () => {
		expect(
			parseEffortRefusal("400 reasoning_effort should be one of ['low', 'high', 'max'].")
		).toEqual({ rejected: undefined, expected: ["low", "high", "max"] });
	});
	it("is a refusal even when it lists nothing", () => {
		expect(parseEffortRefusal('400 unsupported reasoning_effort "medium"')).toEqual({
			rejected: "medium",
			expected: [],
		});
	});
	it("is not one when the message is about something else", () => {
		expect(parseEffortRefusal("400 unsupported max_tokens; expected at most 4096")).toBeNull();
		expect(parseEffortRefusal("The model is overloaded")).toBeNull();
		expect(parseEffortRefusal(undefined)).toBeNull();
		expect(parseEffortRefusal("reasoning_effort was fine")).toBeNull();
	});
});
