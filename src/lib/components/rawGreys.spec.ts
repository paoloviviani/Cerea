import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * No raw grey in components (design refresh, docs/dev/design-tokens.md).
 *
 * A `gray-N` utility plus its `dark:` twin is two decisions that drift; a token (`text-ink-muted`,
 * `bg-hover`, `border-line`, ...) is one that re-themes itself. New code uses tokens, so this fails
 * on any component that is not on the allowlist, and on any allowlisted one whose count went UP.
 * The list only shrinks: when a file's count goes down, lower its number (the test says so), and
 * delete the line when it reaches zero.
 */
const ROOT = new URL("../../", import.meta.url).pathname; // src/
const ALLOW_FILE = new URL("./rawGreys.allowlist.json", import.meta.url);
const GREY =
	/\b(?:text|bg|border|ring|divide|from|to|via|fill|stroke|placeholder|outline|decoration)-(?:gray|slate|zinc|neutral)-\d+/g;

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, out);
		else if (name.endsWith(".svelte")) out.push(path);
	}
	return out;
}

const counts: Record<string, number> = {};
for (const dir of ["lib/components", "routes"]) {
	for (const file of walk(join(ROOT, dir))) {
		const n = (readFileSync(file, "utf8").match(GREY) ?? []).length;
		if (n > 0) counts[relative(ROOT, file)] = n;
	}
}
const allowed = JSON.parse(readFileSync(ALLOW_FILE, "utf8")) as Record<string, number>;

describe("raw greys in components", () => {
	it("appear only in allowlisted files, and never more than allowed", () => {
		const over = Object.entries(counts)
			.filter(([file, n]) => n > (allowed[file] ?? 0))
			.map(([file, n]) => `${file}: ${n} (allowed ${allowed[file] ?? 0})`);
		expect(
			over,
			"use the tokens (text-ink-muted, bg-hover, border-line, ...), see docs/dev/design-tokens.md"
		).toEqual([]);
	});

	it("keeps the allowlist honest: it shrinks as files are migrated", () => {
		const stale = Object.entries(allowed)
			.filter(([file, n]) => (counts[file] ?? 0) < n)
			.map(([file, n]) => `${file}: allowed ${n}, now ${counts[file] ?? 0}; lower or remove it`);
		expect(stale).toEqual([]);
	});
});
