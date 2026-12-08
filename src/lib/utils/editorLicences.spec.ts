/**
 * Licences of the document editor (C273): every package the editor pulls in (the dependency closure
 * of `@milkdown/crepe` in the lockfile) carries an OSI-approved licence. A new package under any
 * other licence fails here, before it reaches a release.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const OSI = new Set([
	"MIT",
	"ISC",
	"Apache-2.0",
	"BSD-2-Clause",
	"BSD-3-Clause",
	"0BSD",
	"MPL-2.0",
	"BlueOak-1.0.0",
]);

type Entry = {
	version?: string;
	license?: string;
	dependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
};

function closure(lock: { packages: Record<string, Entry> }, root: string): string[] {
	const seen = new Set<string>();
	const walk = (name: string, from: string) => {
		// Node resolution: nearest node_modules/<name> upward from the requiring package.
		let base = from;
		for (;;) {
			const path = `${base}node_modules/${name}`;
			if (lock.packages[path]) {
				if (seen.has(path)) return;
				seen.add(path);
				const entry = lock.packages[path];
				for (const dep of Object.keys({
					...entry.dependencies,
					...entry.optionalDependencies,
				})) {
					walk(dep, `${path}/`);
				}
				return;
			}
			if (!base) return;
			base = base.replace(/node_modules\/(@[^/]+\/)?[^/]+\/$/, "");
		}
	};
	walk(root, "");
	return [...seen];
}

describe("the document editor's packages", () => {
	it("are all under OSI-approved licences", () => {
		if (!existsSync("package-lock.json")) return;
		const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
		const names = closure(lock, "@milkdown/crepe");
		expect(names.length).toBeGreaterThan(100);
		const bad = names.flatMap((path) => {
			const license = lock.packages[path].license ?? "";
			// An expression such as "(MIT OR Apache-2.0)": acceptable when every alternative is.
			const parts = license.replace(/[()]/g, "").split(/\s+(?:OR|AND)\s+/);
			return parts.every((p: string) => OSI.has(p)) ? [] : [`${path}: ${license || "none"}`];
		});
		expect(bad).toEqual([]);
	});
});
