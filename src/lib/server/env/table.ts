import { ENV_KEYS, type EnvKey, type KeySpec } from "./schema";

export interface BaselineEntry {
	dotenv: { state: "set" | "commented"; value: string } | null;
	accessors: string[];
	compares: string[];
	files: string[];
}

const CONVENTION: Record<string, string> = {
	"flag-on": 'boolean, on unless exactly "false"',
	"flag-off": 'boolean, on only if exactly "true"',
	"flag-tri": 'tri-state: unset/empty, else exactly "true"',
};

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

function before(e: BaselineEntry): string {
	const c = e.compares.length ? e.compares.map((x) => "`" + x + "`").join(" ") : "string / helper";
	return c;
}

/** The before-and-after table of every key, as markdown. Generated; the spec keeps it current. */
export function renderEnvTable(baseline: Record<string, BaselineEntry>): string {
	const out: string[] = [];
	out.push("# Configuration keys: before and after the typed schema");
	out.push("");
	out.push(
		"Generated from `src/lib/server/env/schema.ts` and the frozen pre-refactor inventory `baseline.before.json` by `table.ts` (the spec `schema.spec.ts` fails when this file is stale; run it with `UPDATE_ENV_TABLE=1` to rewrite it). ADR 0155 step 1: a refactor, no new setting, no changed default."
	);
	out.push("");
	out.push(
		"**Before**: how the code read the key (comparison shapes found at its call sites, `.env` entry, files). **After**: the schema type and where the value comes from. *Source* `config` = environment, overridden by the administrator's saved row when the config manager is on; `env` / `process` = environment only, a database row never changes it. Booleans keep their convention: `on` = on unless exactly `false`, `off` = on only if exactly `true` (exact match: no trimming, `1` and `TRUE` are not `true`). Numbers are carried as the raw string and clamped by the named helper at the site, which is where the default comes from."
	);
	const areas = [...new Set(Object.values(ENV_KEYS).map((s) => (s as KeySpec).area))];
	for (const area of areas) {
		out.push("", `## ${area}`, "");
		out.push(
			"| Key | Before (compares) | `.env` | After: type | Source | Default when unset | Read in (before) |"
		);
		out.push("| --- | --- | --- | --- | --- | --- | --- |");
		for (const key of Object.keys(ENV_KEYS) as EnvKey[]) {
			const spec: KeySpec = ENV_KEYS[key];
			if (spec.area !== area) continue;
			const b: BaselineEntry = baseline[key] ?? {
				dotenv: null,
				accessors: [],
				compares: [],
				files: [],
			};
			const dot = b.dotenv
				? b.dotenv.state === "commented"
					? "commented"
					: b.dotenv.value === ""
						? "empty"
						: "`" + b.dotenv.value + "`"
				: "absent";
			const own = spec.parsedBy ? ` (parsed by ${spec.parsedBy}, not the schema)` : "";
			// A key its module parses is described by that parser, not by the exact-match convention.
			const type = spec.parsedBy
				? (spec.kind === "enum"
						? `enum (${(spec.values ?? []).join(", ")})`
						: spec.kind === "raw"
							? "raw string"
							: (CONVENTION[spec.kind] ?? spec.kind)) + own
				: (CONVENTION[spec.kind] ??
					(spec.kind === "enum" ? `enum (${(spec.values ?? []).join(", ")})` : spec.kind));
			// The stated default wins over the one a convention would derive.
			const def =
				spec.defaultText ??
				(spec.kind === "flag-on"
					? "on"
					: spec.kind === "flag-off"
						? "off"
						: spec.kind === "flag-tri"
							? "undefined"
							: "empty");
			const files = b.files.map((f) => f.replace(/^lib\/server\//, "")).join(", ");
			out.push(
				`| \`${key}\`${spec.public ? " (public)" : ""}${spec.savedOnly ? " (saved row only)" : ""} | ${cell(before(b))} | ${dot} | ${cell(type)} | ${spec.source} | ${cell(def)} | ${cell(files)} |`
			);
		}
	}
	out.push("");
	return out.join("\n");
}
