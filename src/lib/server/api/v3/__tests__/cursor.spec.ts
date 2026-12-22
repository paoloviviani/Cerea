import { describe, expect, it } from "vitest";
import { z } from "zod";
import { pageOf, pageQuery } from "#lib/api/v3/pagination.ts";
import { decodeCursor, encodeCursor } from "../cursor.ts";

const position = z.object({ after: z.string(), n: z.number() });
const raw = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("cursor", () => {
	it("round-trips a position as an opaque string", () => {
		const cursor = encodeCursor("things", position, { after: "abc", n: 2 });
		expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(decodeCursor("things", position, cursor)).toEqual({ after: "abc", n: 2 });
	});

	it.each([
		["not base64 JSON", "%%%"],
		["another version", raw([2, "things", { after: "a", n: 1 }])],
		["another list's", raw([1, "others", { after: "a", n: 1 }])],
		["a wrong position", raw([1, "things", { after: 1 }])],
		["not an array", raw({ after: "a" })],
	])("refuses %s with invalid_cursor", (_, cursor) => {
		expect(() => decodeCursor("things", position, cursor)).toThrow(
			expect.objectContaining({ code: "invalid_cursor", status: 400 })
		);
	});

	it("has the list input and output shapes", () => {
		const query = z.object(pageQuery(20, 50));
		expect(query.parse({})).toEqual({ limit: 20 });
		expect(query.parse({ limit: "50", cursor: "x" })).toEqual({ limit: 50, cursor: "x" });
		expect(query.safeParse({ limit: "51" }).success).toBe(false);
		expect(query.safeParse({ limit: "0" }).success).toBe(false);
		expect(pageOf(z.string()).parse({ items: ["a"], nextCursor: null })).toEqual({
			items: ["a"],
			nextCursor: null,
		});
	});
});
