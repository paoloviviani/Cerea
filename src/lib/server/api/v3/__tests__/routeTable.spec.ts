/**
 * `docs/dev/public-api-routes.md` gives every route a step of the public API or a place outside it
 * (ADR 0169, section 14). This keeps the table true.
 */
import { describe, expect, it } from "vitest";
import table from "../../../../../../docs/dev/public-api-routes.md?raw";

const DOC = "docs/dev/public-api-routes.md";
const METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];

const sources = import.meta.glob("/src/routes/**/+{server,page.server,layout.server}.{ts,js}", {
	query: "?raw",
	import: "default",
	// Without this, `.well-known` is skipped.
	exhaustive: true,
	eager: true,
}) as Record<string, string>;

/** What a route file's row says in its Methods column, `stream` apart. */
function methodsOf(kind: string, source: string): string {
	const exported = new Set<string>();
	for (const [, name] of source.matchAll(
		/^export\s+(?:const|let|(?:async\s+)?function)\s+(\w+)/gm
	)) {
		exported.add(name);
	}
	for (const [, list] of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
		for (const item of list.split(",")) {
			exported.add(
				item
					.trim()
					.split(/\s+as\s+/)
					.at(-1) ?? ""
			);
		}
	}
	if (kind === "layout.server") return "layout load";
	if (kind === "page.server") {
		return ["load", "actions"].filter((name) => exported.has(name)).join(" ");
	}
	return METHODS.filter((method) => exported.has(method)).join(" ") || "any";
}

/** One key per route file: its directory, and for page code which kind it is. */
function key(route: string, methods: string): string {
	if (methods === "layout load") return `${route} (layout)`;
	return /^(load|actions)/.test(methods) ? `${route} (page)` : route;
}

const files = new Map(
	Object.entries(sources).map(([file, source]) => {
		const [, dir, kind] = /^\/src\/routes(.*)\/\+([\w.]+)\.[tj]s$/.exec(file) ?? [];
		const methods = methodsOf(kind, source);
		return [key(dir || "/", methods), methods];
	})
);

const rows = [...table.matchAll(/^\| `(\/[^`]*)` +\|([^|]*)\|[^|]*\|([^|]*)\|$/gm)].map(
	([, route, methods, place]) => {
		const plain = methods.trim().replace(/, stream$/, "");
		return { key: key(route, plain), methods: plain, place: place.trim() };
	}
);
const listed = new Set(rows.map((row) => row.key));

describe(DOC, () => {
	it("has a row for every route file", () => {
		expect(
			[...files.keys()].filter((route) => !listed.has(route)),
			`Add a row to ${DOC} for each route below: its methods, what it is for, and its place (a step of the public API, or why it stays outside).`
		).toEqual([]);
	});

	it("names no route that is gone", () => {
		expect(
			rows.filter((row) => !files.has(row.key)).map((row) => row.key),
			`These rows of ${DOC} have no route file. Delete them, or correct the path.`
		).toEqual([]);
	});

	it("lists each route once", () => {
		const twice = rows.map((row) => row.key).filter((k, i, all) => all.indexOf(k) !== i);
		expect(twice, `Keep one row for each of these in ${DOC}.`).toEqual([]);
	});

	it("gives each route's methods", () => {
		const wrong = rows
			.filter((row) => files.has(row.key) && files.get(row.key) !== row.methods)
			.map((row) => `${row.key}: the file has "${files.get(row.key)}", not "${row.methods}"`);
		expect(wrong, `Correct the Methods column of ${DOC}.`).toEqual([]);
	});

	it("gives each route a place", () => {
		const wrong = rows
			.filter((row) => !/^([0-4]|(outside|removed): .+)$/.test(row.place))
			.map((row) => `${row.key}: "${row.place}"`);
		expect(
			wrong,
			`In ${DOC} a place is 0 to 4, "outside: <why>" or "removed: <why>". Choose one.`
		).toEqual([]);
	});
});
