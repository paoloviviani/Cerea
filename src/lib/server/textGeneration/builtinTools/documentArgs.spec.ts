import { describe, expect, it, vi } from "vitest";

vi.mock("$lib/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { lenientArg, undecodableMessage } = await import("./documentArgs");

describe("lenientArg", () => {
	it("passes a value of the right shape through untouched", () => {
		expect(lenientArg("t", "spec", { a: 1 }, "object")).toEqual({
			ok: true,
			value: { a: 1 },
			stringified: false,
		});
		expect(lenientArg("t", "ops", [1], "array")).toMatchObject({ ok: true, stringified: false });
	});

	it("parses a JSON string of the right shape, once or twice encoded", () => {
		const once = JSON.stringify({ a: [1, 2] });
		expect(lenientArg("t", "spec", once, "object")).toEqual({
			ok: true,
			value: { a: [1, 2] },
			stringified: true,
		});
		expect(lenientArg("t", "spec", JSON.stringify(once), "object")).toMatchObject({
			ok: true,
			value: { a: [1, 2] },
		});
	});

	it("tells a cut-off string from a missing value and a wrong shape", () => {
		expect(lenientArg("t", "spec", '{"a":[1,', "object")).toMatchObject({
			ok: false,
			reason: "undecodable",
		});
		expect(lenientArg("t", "spec", undefined, "object")).toMatchObject({ reason: "missing" });
		expect(lenientArg("t", "spec", null, "object")).toMatchObject({ reason: "missing" });
		expect(lenientArg("t", "spec", [], "object")).toMatchObject({ reason: "shape" });
		expect(lenientArg("t", "spec", 7, "object")).toMatchObject({ reason: "shape" });
		expect(lenientArg("t", "ops", '{"a":1}', "array")).toMatchObject({ reason: "shape" });
	});

	it("explains a cut-off argument with advice to send less", () => {
		const text = undecodableMessage("spec", "object", "fewer slides.");
		expect(text).toContain("cut off");
		expect(text).toContain("fewer slides.");
		expect(text).not.toContain("Give");
	});
});
