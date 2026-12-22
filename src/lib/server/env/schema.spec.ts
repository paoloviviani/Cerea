import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
	ENV_KEYS,
	NOT_CONFIGURATION,
	parseEnv,
	parseFlag,
	type EnvKey,
	type KeySpec,
} from "./schema";
import { renderEnvTable, type BaselineEntry } from "./table";
import baselineJson from "./baseline.before.json";

const ROOT = join(__dirname, "..", "..", "..", "..");
const SRC = join(ROOT, "src");
const baseline = baselineJson as unknown as Record<string, BaselineEntry>;

function sourceFiles(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) sourceFiles(path, out);
		else if (/\.(ts|svelte)$/.test(name) && !/\.(spec|test)\.ts$/.test(name)) {
			if (!relative(SRC, path).split("/").includes("__tests__")) out.push(path);
		}
	}
	return out;
}

// Every way the code reads a setting by name. `appConfig.X` and the schema itself are reads too.
// Aliases such as `privateEnv.X` / `dynamicEnv.X` match through `\w*[Ee]nv`.
export const READ_PATTERNS = [
	/\b(?:config|publicConfig|publicEnv|serverEnv|configStore|appConfig|\w*[Ee]nv)\??\.([A-Z][A-Z0-9_]{2,})\b/g,
	/\b(?:config|publicConfig|\w*[Ee]nv)\??\.get\(\s*["']([A-Z][A-Z0-9_]+)["']/g,
	/\b(?:getSaved|Reflect\.get)\(\s*(?:\w+,\s*)?["']([A-Z][A-Z0-9_]+)["']/g,
	/\bprocess\.env\.([A-Z][A-Z0-9_]+)/g,
	// Bracket reads: env["X"], process.env["X"], appConfig['X'].
	/\b(?:config|publicConfig|appConfig|process\.env|\w*[Ee]nv)\??\.?\[\s*["']([A-Z][A-Z0-9_]{2,})["']\s*\]/g,
];

/** Names destructured from an env object: `const { A, B: b } = env;` / `= process.env`. */
const DESTRUCTURE = /\{([^{}]*)\}\s*=\s*(?:process\.env|\w*[Ee]nv|config|appConfig)\b/g;
/** Named imports from `$env/static/(private|public)` and `$env/dynamic/*`. */
const STATIC_IMPORT =
	/import\s*\{([^}]*)\}\s*from\s*["']\$env\/(?:static|dynamic)\/(?:private|public)["']/g;

/** Source with `//` and block comments removed, so a key in prose is not a read. Strings are left alone. */
export function stripComments(text: string): string {
	return text
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

/** Every key a piece of source reads, by any of the shapes above. */
export function keysReadIn(rawText: string): Set<string> {
	const text = stripComments(rawText);
	const read = new Set<string>();
	for (const pattern of READ_PATTERNS) for (const m of text.matchAll(pattern)) read.add(m[1]);
	for (const pattern of [DESTRUCTURE, STATIC_IMPORT]) {
		for (const m of text.matchAll(pattern)) {
			for (const part of m[1].split(",")) {
				const name = part
					.trim()
					.split(/\s*(?::|\bas\b)\s*/)[0]
					.trim();
				if (/^[A-Z][A-Z0-9_]{2,}$/.test(name)) read.add(name);
			}
		}
	}
	return read;
}

function keysReadInSrc(): Set<string> {
	const read = new Set<string>();
	for (const file of sourceFiles(SRC)) {
		if (file.includes(join("server", "env") + "/")) continue; // the schema itself
		const text = readFileSync(file, "utf8");
		for (const key of keysReadIn(text)) read.add(key);
		// blobs/config.ts reads its keys through a getter argument.
		if (file.endsWith("blobs/config.ts")) {
			for (const m of stripComments(text).matchAll(/["'](CHAT_(?:BLOB_STORE|S3_[A-Z_]+))["']/g))
				read.add(m[1]);
		}
	}
	return read;
}

describe("the environment schema covers the code", () => {
	it("declares every key read in src/, so a new key cannot be added without it", () => {
		const missing = [...keysReadInSrc()]
			.filter((key) => !(key in ENV_KEYS) && !NOT_CONFIGURATION.includes(key))
			.sort();
		expect(missing).toEqual([]);
	});

	it("declares no key the code no longer reads", () => {
		const read = keysReadInSrc();
		// PUBLIC_ANNOUNCEMENT_BANNERS is only named inside commented-out markup in ChatIntroduction.svelte
		// and is still shipped in `.env`; declared so the file stays valid until it is removed with the markup.
		const declaredUnread = ["PUBLIC_ANNOUNCEMENT_BANNERS"];
		const stale = Object.keys(ENV_KEYS).filter(
			(key) => !read.has(key) && !declaredUnread.includes(key)
		);
		expect(stale).toEqual([]);
	});

	// `baseline.before.json` is a historical record of the pre-refactor inventory. Keys added after it
	// are allowed (and need no entry there); the table renders them without a "before" column.
	it("keeps the saved-row-only list equal to the keys flagged savedOnly", () => {
		const flagged = Object.keys(ENV_KEYS).filter(
			(key) => (ENV_KEYS[key as EnvKey] as KeySpec).savedOnly
		);
		expect(flagged).toEqual(["CLOUD_ENVIRONMENTS_ENABLED"]);
	});
});

describe("before and after agree key by key", () => {
	it("gives each boolean the convention its call sites had", () => {
		const wrong: string[] = [];
		for (const key of Object.keys(ENV_KEYS) as EnvKey[]) {
			const { kind } = ENV_KEYS[key] as KeySpec;
			const cmp = baseline[key]?.compares ?? [];
			if (!cmp.length) continue;
			// A "disabled" variable is read as `!== "true"`; the schema keeps it "on only if true".
			const positive = (c: string) => c === "===true" || c === "!==true";
			const expected =
				cmp.includes("!==false") || cmp.includes("===false")
					? "flag-on"
					: cmp.some(positive)
						? "flag-off"
						: null;
			if (expected && kind !== expected && kind !== "flag-tri")
				wrong.push(`${key}: ${kind} vs ${cmp}`);
		}
		// `!== "off"` is a word, not a flag; COOKIE_SECURE is the tri-state.
		expect(wrong).toEqual([]);
	});

	it("has every key set in the shipped defaults file in the schema, with a value the schema accepts", () => {
		const env = readFileSync(join(ROOT, ".env"), "utf8");
		const entries = [...env.matchAll(/^([A-Z][A-Z0-9_]+)=(.*)$/gm)].map((m) => ({
			key: m[1],
			value: m[2].trim().replace(/^"|"$/g, ""),
		}));
		const unknown = entries.filter(
			(e) => !(e.key in ENV_KEYS) && !NOT_CONFIGURATION.includes(e.key)
		);
		expect(unknown.map((e) => e.key)).toEqual([]);
		const { warnings } = parseEnv((key) => entries.find((e) => e.key === key)?.value);
		expect(warnings).toEqual([]);
	});

	it("has a committed before-and-after table that matches the schema", () => {
		const path = join(ROOT, "docs", "dev", "configuration-keys.md");
		const text = renderEnvTable(baseline);
		if (process.env.UPDATE_ENV_TABLE) writeFileSync(path, text);
		expect(readFileSync(path, "utf8")).toBe(text);
	});
});

describe("the one boolean parser keeps each convention exactly", () => {
	const inputs: (string | undefined)[] = [
		undefined,
		"",
		"true",
		"false",
		"1",
		"0",
		"TRUE",
		"False",
		" true",
		"yes",
		"off",
	];
	it('"on" is `!== "false"`', () => {
		for (const v of inputs) expect(parseFlag("flag-on", v), String(v)).toBe(v !== "false");
	});
	it('"off" is `=== "true"`', () => {
		for (const v of inputs) expect(parseFlag("flag-off", v), String(v)).toBe(v === "true");
	});
	it('the tri-state is unset/empty -> undefined, else `=== "true"`', () => {
		for (const v of inputs) {
			expect(parseFlag("flag-tri", v), String(v)).toBe(
				v === "" || v === undefined ? undefined : v === "true"
			);
		}
	});
});

describe("parseEnv", () => {
	it("freezes the typed object and never throws", () => {
		const { config, warnings } = parseEnv(() => undefined);
		expect(Object.isFrozen(config)).toBe(true);
		expect(warnings).toEqual([]);
		expect(config.CHAT_CODE_MODE).toBe(true); // on unless false
		expect(config.CODE_AGENTS_ENABLED).toBe(false); // on only if true
		expect(config.COOKIE_SECURE).toBeUndefined();
	});

	it("warns about a bad value by key and reason, never echoing the value, and still reads it the old way", () => {
		const { config, warnings } = parseEnv(
			(key) =>
				({
					CODE_AGENTS_ENABLED: "1",
					CHAT_MEMORY_ENABLED: "0",
					METRICS_PORT: "abc",
					OPENAI_API_KEY: "sk-secret",
				})[key as string]
		);
		expect(config.CODE_AGENTS_ENABLED).toBe(false);
		expect(config.CHAT_MEMORY_ENABLED).toBe(true);
		expect(warnings.map((w) => w.key).sort()).toEqual([
			"CHAT_MEMORY_ENABLED",
			"CODE_AGENTS_ENABLED",
			"METRICS_PORT",
		]);
		expect(JSON.stringify(warnings)).not.toContain("sk-secret");
	});
});

describe("boot validation never says something false", () => {
	const warn = (values: Record<string, string>) =>
		parseEnv((key) => values[key]).warnings.map((w) => `${w.key}: ${w.message}`);

	it("accepts the values the reading sites normalise", () => {
		expect(
			warn({
				CHAT_CODE_EXECUTION: " Server ",
				CHAT_BLOB_STORE: "S3",
				CODE_MACHINE_FLOW: "Device",
				SANDBOX: "Remote",
				CLOUD_ENVIRONMENTS: " LOCAL",
				CHAT_S3_FORCE_PATH_STYLE: "1",
				CHAT_S3_CREATE_BUCKET: "Yes",
				SANDBOX_MACHINES_ENABLED: "TRUE",
				SANDBOX_MANAGER_TLS_INSECURE: "TRUE",
				CHAT_TURN_MAX_MINUTES: "45min",
			})
		).toEqual([]);
	});

	it("accepts any value for the retired FETCH_BACKEND", () => {
		expect(warn({ FETCH_BACKEND: "Direct" })).toEqual([]);
	});

	it("does not claim a fallback the site does not have", () => {
		const [enumMsg] = warn({ SANDBOX: "bogus" });
		expect(enumMsg).toContain("not a recognised value");
		expect(enumMsg).toContain("sandbox/config.ts");
		expect(enumMsg).not.toContain("read as the default");
		const [numMsg] = warn({ METRICS_PORT: "abc" });
		expect(numMsg).not.toContain("read as the default");
		expect(warn({ CHAT_TURN_MAX_MINUTES: "min45" })).toHaveLength(1);
	});

	it("returns an own-parser flag as the raw string", () => {
		const { config } = parseEnv((key) => ({ CHAT_S3_FORCE_PATH_STYLE: "yes" })[key as string]);
		expect(config.CHAT_S3_FORCE_PATH_STYLE).toBe("yes");
		expect(parseEnv(() => undefined).config.SANDBOX_MACHINES_ENABLED).toBe("");
	});
});

describe("the read-pattern scan", () => {
	it("finds aliases, bracket reads, destructuring and static imports", () => {
		const found = keysReadIn(`
			privateEnv.AAA_KEY; dynamicEnv.BBB_KEY; env["CCC_KEY"]; process.env['DDD_KEY'];
			const { EEE_KEY, FFF_KEY: renamed } = env;
			import { GGG_KEY } from "$env/static/private";
			appConfig.HHH_KEY;
		`);
		for (const k of [
			"AAA_KEY",
			"BBB_KEY",
			"CCC_KEY",
			"DDD_KEY",
			"EEE_KEY",
			"FFF_KEY",
			"GGG_KEY",
			"HHH_KEY",
		])
			expect(found.has(k), k).toBe(true);
	});
	it("ignores keys that only appear in comments", () => {
		const found = keysReadIn(
			`// env.COMMENTED_KEY\n/* process.env.BLOCK_KEY */\nconst a = 1; // config.TRAILING_KEY`
		);
		expect([...found]).toEqual([]);
	});
});

describe("appConfig leaves out saved-row-only keys", () => {
	it("does not expose CLOUD_ENVIRONMENTS_ENABLED", async () => {
		vi.resetModules();
		vi.doMock("$env/dynamic/private", () => ({ env: {} }));
		vi.doMock("#lib/server/config.ts", () => ({ config: {} }));
		const { appConfig } = await import("../appConfig");
		expect("CLOUD_ENVIRONMENTS_ENABLED" in appConfig).toBe(false);
		expect("CHAT_CODE_MODE" in appConfig).toBe(true);
	});
});
