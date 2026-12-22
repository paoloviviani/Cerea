import { describe, expect, it } from "vitest";
import {
	breakingEventChanges,
	breakingMustFail,
	revisionProblem,
	type ApiDocument,
} from "#lib/api/v3/eventCompat.ts";

type Schema = Record<string, unknown>;

const base: Schema = {
	type: "object",
	properties: {
		id: { type: "string" },
		count: { type: "integer" },
		note: { type: "string" },
		state: { type: "string", enum: ["a", "b"] },
		kind: { type: "string", "x-extensible-enum": ["x", "y"] },
		items: {
			type: "array",
			items: { type: "object", properties: { n: { type: "number" } } },
		},
	},
	required: ["id", "count"],
};

function doc(schema: Schema | null, status = "preview", revision = 1): ApiDocument {
	return {
		info: { "x-status": status, "x-revision": revision },
		paths: {
			"/api/v3/s": {
				get: { "x-events": schema ? { tick: { $ref: "#/components/schemas/Tick" } } : {} },
			},
		},
		components: { schemas: schema ? { Tick: schema } : {} },
	};
}

interface Editable {
	properties: Record<string, Schema>;
	required: string[];
}

function changed(edit: (schema: Editable) => void) {
	const copy = structuredClone(base) as unknown as Editable & Schema;
	edit(copy);
	return breakingEventChanges(doc(base), doc(copy));
}

describe("breaking changes to stream events", () => {
	it("accepts an unchanged document and additions", () => {
		expect(breakingEventChanges(doc(base), doc(base))).toEqual([]);
		expect(
			changed((s) => {
				s.properties["extra"] = { type: "string" };
				s.properties["kind"]["x-extensible-enum"] = ["x", "y", "z"];
			})
		).toEqual([]);
	});

	it.each([
		["removed kind", () => breakingEventChanges(doc(base), doc(null))],
		["removed field", () => changed((s) => delete s.properties["note"])],
		[
			"removed field",
			() => changed((s) => delete (s.properties["items"].items as Editable).properties["n"]),
		],
		["newly required", () => changed((s) => s.required.push("note"))],
		["no longer always sent", () => changed((s) => (s.required = ["id"]))],
		["changed type", () => changed((s) => (s.properties["id"] = { type: "number" }))],
		["narrowed enum", () => changed((s) => (s.properties["state"].enum = ["a"]))],
		["narrowed enum", () => changed((s) => (s.properties["kind"]["x-extensible-enum"] = ["x"]))],
		["widened closed enum", () => changed((s) => (s.properties["state"].enum = ["a", "b", "c"]))],
	])("reports a %s", (what, run) => {
		expect(run()).toEqual([expect.stringContaining(what)]);
	});

	it("fails the build only once a document says stable", () => {
		expect(breakingMustFail(doc(base), doc(base))).toBe(false);
		expect(breakingMustFail(doc(base), doc(base, "stable"))).toBe(true);
		expect(breakingMustFail(doc(base, "stable"), doc(base))).toBe(true);
	});

	it("asks for a higher revision when the contract changed", () => {
		const other = { ...base, required: [] };
		expect(revisionProblem(doc(base), doc(base))).toBeNull();
		expect(revisionProblem(doc(base), doc(other))).toContain("API_REVISION");
		expect(revisionProblem(doc(base), doc(other, "preview", 2))).toBeNull();
	});
});
