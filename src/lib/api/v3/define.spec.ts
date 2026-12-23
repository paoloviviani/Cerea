import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineEndpoint, isList } from "./define.ts";

const entry = (p: z.ZodType) =>
	defineEndpoint({
		name: "testList",
		method: "GET",
		path: "/api/v3/test",
		area: "server",
		access: "public",
		recentSignIn: false,
		summary: "A test entry.",
		errors: [],
		query: z.object({ p }),
		response: z.object({}),
	});

const list = z.array(z.string());

describe("a list in the query", () => {
	it("is seen through what wraps it", () => {
		for (const schema of [list, list.optional(), list.default([]), list.transform((a) => a[0])]) {
			expect(isList(schema)).toBe(true);
			expect(() => entry(schema)).not.toThrow();
		}
		expect(isList(z.string())).toBe(false);
	});

	it("is refused at load where only the first value would be read", () => {
		const split = (value: unknown) => value;
		for (const schema of [
			z.preprocess(split, list),
			z.preprocess(split, list).optional(),
			z.union([z.string(), list]),
		]) {
			expect(() => entry(schema)).toThrow("p: ");
		}
	});
});
