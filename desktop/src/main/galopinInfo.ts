/** What the galopin tab shows, worked out from files and PATH (no galopin command needed). */
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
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

/**
 * Whose browser entry (`cerea-playwright`, or the retired `cerea-browser`) mcp.json holds. `app` only when the entry drives THIS profile's connect
 * file (the endpoint file the app writes for the profile, `--connect-file`); any other entry (a
 * standalone browser from the command line, or the connect file of another profile or install) is
 * `standalone`, which the app never reports as its own and never replaces without asking.
 */
export type BrowserOwner = "app" | "standalone" | "none";

export function browserOwner(entry: unknown, connectFile: string | undefined): BrowserOwner {
	if (entry === undefined || entry === null) return "none";
	const args = (entry as { args?: unknown }).args;
	if (!Array.isArray(args) || !connectFile) return "standalone";
	const at = args.indexOf("--connect-file");
	const value = at >= 0 ? args[at + 1] : undefined;
	return typeof value === "string" && resolve(value) === resolve(connectFile)
		? "app"
		: "standalone";
}

/** The managed browser entries: Playwright MCP (ADR 0144) and the retired runtime an older galopin may still have. Either is the browser, not a connector. */
const BROWSER_ENTRIES = ["cerea-playwright", "cerea-browser"] as const;

/**
 * How many local connectors mcp.json lists (the browser is not one of them), and whose browser entry it
 * holds. `engine` is "playwright" when that entry is Playwright's (galopin keeps one browser entry at a
 * time; the Playwright one wins if a hand edit left both), `retired` when it is the old `cerea-browser`,
 * which the app replaces at start (`galopin browser setup` moves the computer over). Playwright drives
 * this app's panel through `galopin browser mcp-launch --connect-file <file>`, the same flag.
 */
export function mcpSummary(
	file: string,
	connectFile?: string
): { connectors: number; browser: BrowserOwner; engine?: "playwright"; retired?: true } {
	try {
		const servers =
			(JSON.parse(readFileSync(file, "utf8")) as { mcpServers?: Record<string, unknown> })
				.mcpServers ?? {};
		const name = BROWSER_ENTRIES.find((n) => servers[n] !== undefined && servers[n] !== null);
		return {
			connectors: Object.keys(servers).filter(
				(n) => !(BROWSER_ENTRIES as readonly string[]).includes(n)
			).length,
			browser: browserOwner(name ? servers[name] : undefined, connectFile),
			...(name === "cerea-playwright" ? { engine: "playwright" as const } : {}),
			...(name === "cerea-browser" ? { retired: true as const } : {}),
		};
	} catch {
		return { connectors: 0, browser: "none" };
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
