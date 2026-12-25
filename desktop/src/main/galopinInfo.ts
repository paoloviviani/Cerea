/** What the galopin tab shows, worked out from files and PATH (no galopin command needed). */
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, normalize, resolve, sep } from "node:path";
import type { OwnEngine, Tool } from "../shared/ipc.ts";

export const TOOL_LABELS: Record<Tool, string> = {
	opencode: "opencode",
	goose: "goose",
	vibe: "Vibe",
	claude: "Claude Code",
};

/** The command each tool is found by on PATH. */
const COMMAND: Record<Tool, string> = {
	opencode: "opencode",
	goose: "goose",
	vibe: "vibe",
	claude: "claude",
};

/** Where `galopin setup TOOL --default` puts its shim, under the install directory. */
export const shimFile = (installDir: string, tool: Tool) => join(installDir, "galopin-shims", tool);

/** Where `galopin engine install` (and the install script) puts galopin's own engine, under its directory. */
const OWN_COPY: Record<OwnEngine, string[]> = {
	goose: ["galopin-goose", "goose"],
	vibe: ["galopin-vibe", "venv", "bin", "python"],
};

export const isOwnEngine = (engine: string): engine is OwnEngine =>
	engine === "goose" || engine === "vibe";

/**
 * Whether the paired engine is there. Only goose and Vibe can be told reliably: `galopin run` runs
 * galopin's own copy (or the developer's override variable) and nothing else. opencode is found in
 * more places than the app can see, so it is never reported missing.
 */
export function engineInstalled(opts: {
	engine: string;
	installDir: string;
	env?: NodeJS.ProcessEnv;
	exists?: (p: string) => boolean;
}): boolean {
	const { engine } = opts;
	if (!isOwnEngine(engine)) return true;
	if (opts.env?.[`GALOPIN_${engine.toUpperCase()}_BIN`]) return true;
	return (opts.exists ?? existsSync)(join(opts.installDir, ...OWN_COPY[engine]));
}

/**
 * Where tools are installed that an app opened from the Finder or a desktop menu does not have on
 * its PATH. `galopin launch` adds the same ones (addToolDirsToPath, agent/launch_cmd.go).
 */
const toolDirs = (home: string) => [
	join(home, ".opencode", "bin"),
	join(home, ".local", "bin"),
	"/opt/homebrew/bin",
	"/usr/local/bin",
	join(home, ".claude", "local"),
];

export function toolsInfo(opts: {
	path: string;
	home: string;
	/** The directory galopin's shims live in: its own `claude` shim is not the tool being installed. */
	installDir: string;
	exists?: (p: string) => boolean;
}): { tool: Tool; label: string; installed: boolean; byDefault: boolean }[] {
	const exists = opts.exists ?? existsSync;
	const shims = resolve(join(opts.installDir, "galopin-shims"));
	const dirs = [...opts.path.split(delimiter).filter(Boolean), ...toolDirs(opts.home)].filter(
		(d) => resolve(d) !== shims
	);
	return (Object.keys(COMMAND) as Tool[]).map((tool) => ({
		tool,
		label: TOOL_LABELS[tool],
		installed:
			dirs.some((d) => exists(join(d, COMMAND[tool]))) ||
			// `galopin launch goose|vibe` runs galopin's own copy when there is one
			(isOwnEngine(tool) && exists(join(opts.installDir, ...OWN_COPY[tool]))),
		byDefault: exists(shimFile(opts.installDir, tool)),
	}));
}

/** A flag's value in a server entry's arguments, as `--flag value` or `--flag=value`. */
function flagValue(entry: unknown, flag: string): string | undefined {
	const args = (entry as { args?: unknown } | null | undefined)?.args;
	if (!Array.isArray(args)) return undefined;
	for (const [i, arg] of args.entries()) {
		if (typeof arg !== "string") continue;
		if (arg === flag) return typeof args[i + 1] === "string" ? args[i + 1] : undefined;
		if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
	}
	return undefined;
}

/**
 * Whether what a browser entry runs is gone: the Playwright MCP that `galopin browser setup`
 * installs in the entry's state directory, or what setup recorded about it.
 */
export function engineMissing(
	entry: unknown,
	exists: (p: string) => boolean = existsSync
): boolean {
	const stateDir = flagValue(entry, "--state-dir");
	if (stateDir === undefined) return false;
	const dir = join(stateDir, "browser");
	return !(
		exists(join(dir, "playwright-mcp", "node_modules", "@playwright", "mcp", "cli.js")) &&
		exists(join(dir, "playwright.json"))
	);
}

/**
 * Whose browser entry (`cerea-playwright`) mcp.json holds: `app` when it drives THIS profile's connect
 * file (the endpoint file the app writes for the profile, `--connect-file`), `other` when it drives
 * the connect file of another profile or install, `custom` when it has no connect file and galopin
 * did not write it (the user's own server under that name). The app never replaces `other` or
 * `custom` without asking. No entry, or a browser an older galopin ran by itself, is `none`: the app
 * registers its own.
 */
export type BrowserOwner = "app" | "other" | "custom" | "none";

export function browserOwner(
	entry: unknown,
	connectFile: string | undefined,
	stateDir: string
): BrowserOwner {
	if (entry === undefined) return "none";
	const value = flagValue(entry, "--connect-file");
	if (value === undefined) return writtenByGalopin(entry, stateDir) ? "none" : "custom";
	return connectFile && resolve(value) === resolve(connectFile) ? "app" : "other";
}

/**
 * Whether galopin wrote an entry: it says so, or it runs what is in galopin's own browser folder.
 * The same rule as `writtenByGalopin` in agent/browser_retire.go.
 */
function writtenByGalopin(entry: unknown, stateDir: string): boolean {
	const { args, description } = (entry ?? {}) as { args?: unknown; description?: unknown };
	if (typeof description === "string" && description.includes("managed by 'galopin browser'"))
		return true;
	const dir = join(stateDir, "browser");
	return (
		Array.isArray(args) &&
		args.some((a) => {
			if (typeof a !== "string" || a === "") return false;
			const path = normalize(a);
			return path === dir || path.startsWith(dir + sep);
		})
	);
}

/** The managed browser entries: the browser, not a connector. `cerea-browser` is an old one galopin removes. */
const BROWSER_ENTRIES = ["cerea-playwright", "cerea-browser"];

/**
 * How many local connectors mcp.json lists (the browser is not one of them), and whose browser entry it
 * holds. Playwright drives this app's panel through `galopin browser mcp-launch --connect-file <file>`.
 */
export function mcpSummary(
	file: string,
	connectFile?: string
): { connectors: number; browser: BrowserOwner; engineMissing: boolean } {
	try {
		const servers =
			(JSON.parse(readFileSync(file, "utf8")) as { mcpServers?: Record<string, unknown> })
				.mcpServers ?? {};
		return {
			connectors: Object.keys(servers).filter((n) => !BROWSER_ENTRIES.includes(n)).length,
			// galopin's state directory is the one mcp.json is in
			browser: browserOwner(servers["cerea-playwright"], connectFile, dirname(file)),
			engineMissing: engineMissing(servers["cerea-playwright"]),
		};
	} catch {
		return { connectors: 0, browser: "none", engineMissing: false };
	}
}

/**
 * The sign-in is expired when the latest word about it in galopin's output is the gateway's refusal,
 * and revoked when it is galopin's refusal of a machine removed in the chat's /code panel: signing
 * in again cannot bring that one back, only pairing again can.
 */
export function signInState(lines: string[]): "ok" | "expired" | "revoked" {
	for (let i = lines.length - 1; i >= 0; i--) {
		const l = lines[i];
		if (/revoked in the chat's \/code panel/i.test(l)) return "revoked";
		if (/invalid_grant|galopin auth login|sign-in to the gateway expired/i.test(l))
			return "expired";
		if (/link: connected|signed in|enrolled|paired\b/i.test(l)) return "ok";
	}
	return "ok";
}

export { dedupeLog } from "../shared/dedupe.ts";
