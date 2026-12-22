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

/** A document with one event whose schema is `Tick`, beside the named schemas given. */
function withSchemas(tick: Schema, others: Record<string, Schema> = {}): ApiDocument {
	const made = doc(tick);
	return { ...made, components: { schemas: { Tick: tick, ...others } } };
}

const object = (properties: Record<string, Schema>): Schema => ({ type: "object", properties });
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const text = { type: "string" };

describe("comparing referenced schemas", () => {
	it("compares each place on its own when inline objects become one reference", () => {
		const released = withSchemas(
			object({ p: object({ x: text }), q: object({ x: text, y: text }) })
		);
		const current = withSchemas(object({ p: ref("Pair"), q: ref("Pair") }), {
			Pair: object({ x: text }),
		});
		expect(breakingEventChanges(released, current)).toEqual([
			expect.stringContaining(".q.y: removed field"),
		]);
	});

	it("does not let a failed union trial hide a later change", () => {
		const others = { A: object({ a: text }), B: object({ b: text }) };
		const released = withSchemas(
			object({ u: { anyOf: [ref("A"), ref("B")] }, v: ref("A") }),
			others
		);
		const current = withSchemas(
			object({ u: { anyOf: [ref("B"), ref("A")] }, v: ref("B") }),
			others
		);
		expect(breakingEventChanges(released, current)).toEqual([
			expect.stringContaining(".v.a: removed field"),
		]);
	});

	it("ends on recursive schemas, also when references fall at different depths", () => {
		const released = withSchemas(object({ next: ref("Node") }), {
			Node: object({ next: object({ next: ref("Node") }) }),
		});
		const current = withSchemas(object({ next: object({ next: ref("Other") }) }), {
			Other: object({ next: object({ next: ref("Other") }) }),
		});
		expect(breakingEventChanges(released, current)).toEqual([]);
	});

	it("follows a component that only names another", () => {
		const released = withSchemas(ref("Alias"), { Alias: ref("A"), A: object({ a: text }) });
		const current = withSchemas(ref("Alias"), { Alias: ref("A"), A: object({}) });
		expect(breakingEventChanges(released, current)).toEqual([
			expect.stringContaining("removed field"),
		]);
	});

	it("reports a changed format", () => {
		const at = (format: string) => withSchemas(object({ at: { type: "string", format } }));
		expect(breakingEventChanges(at("date-time"), at("uuid"))).toEqual([
			expect.stringContaining(".at: changed format"),
		]);
	});
});

describe("unions that refer to each other", () => {
	const count = 4;
	const numbers = Array.from({ length: count }, (_, i) => i);
	const union = (prefix: string): Schema => ({
		anyOf: numbers.map((i) => ref(`${prefix}${i}`)),
	});
	/** Each variant can hold any variant again. */
	function variants(prefix: string, edit: (made: Record<string, Schema>) => void = () => {}) {
		const made = Object.fromEntries(
			numbers.map((i) => [
				`${prefix}${i}`,
				{
					type: "object",
					properties: { type: { type: "string", const: `v${i}` }, child: union(prefix) },
					required: ["type"],
				} as Schema,
			])
		);
		edit(made);
		// The union is met in many places of one event.
		const places = Array.from({ length: 12 }, (_, i) => [`p${i}`, union(prefix)]);
		return withSchemas(object(Object.fromEntries(places)), made);
	}

	// Comparing once per path takes several seconds here, and minutes with one more variant.
	it.each([
		["under the same names", "V"],
		["renamed, so paired by their fixed values", "W"],
	])(
		"are compared quickly %s",
		(_, prefix) => {
			const started = performance.now();
			expect(breakingEventChanges(variants("V"), variants(prefix))).toEqual([]);
			expect(performance.now() - started).toBeLessThan(2_000);
		},
		60_000
	);

	it("still report a change in one of them, quickly", () => {
		const current = variants("V", (made) => {
			(made.V3.properties as Record<string, Schema>).type.const = "other";
		});
		const started = performance.now();
		expect(breakingEventChanges(variants("V"), current)).not.toEqual([]);
		expect(performance.now() - started).toBeLessThan(2_000);
	}, 60_000);

	it("forget what was concluded while assuming a pair that turned out different", () => {
		const released = withSchemas(object({ u: { anyOf: [ref("A"), ref("C")] }, v: ref("B") }), {
			A: object({ next: ref("B"), a: text }),
			B: object({ next: ref("A") }),
			C: object({}),
		});
		const current = withSchemas(object({ u: { anyOf: [ref("A"), ref("C")] }, v: ref("B") }), {
			A: object({ next: ref("B") }),
			B: object({ next: ref("A") }),
			C: object({}),
		});
		expect(breakingEventChanges(released, current)).toContainEqual(
			expect.stringContaining(".v.next.a: removed field")
		);
	});
});
