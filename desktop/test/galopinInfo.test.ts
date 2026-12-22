import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	browserOwner,
	dedupeLog,
	engineInstalled,
	mcpSummary,
	signInState,
	toolsInfo,
} from "../src/main/galopinInfo.ts";

describe("coding tools", () => {
	it("finds each tool on PATH, ignores galopin's own shims, and sees a default shim", () => {
		const present = new Set([
			"/usr/bin/claude",
			"/opt/shims/galopin-shims/opencode",
			"/opt/shims/galopin-shims/claude",
		]);
		const t = toolsInfo({
			path: ["/opt/shims/galopin-shims", "/usr/bin"].join(":"),
			home: "/home/u",
			installDir: "/opt/shims",
			exists: (p) => present.has(p),
		});
		const by = Object.fromEntries(t.map((x) => [x.tool, x]));
		expect(by.claude).toMatchObject({ installed: true, byDefault: true, label: "Claude Code" });
		// the opencode shim is on PATH but is not the tool: opencode is not installed
		expect(by.opencode).toMatchObject({ installed: false, byDefault: true });
		expect(by.goose).toMatchObject({ installed: false, byDefault: false });
		expect(by.vibe.label).toBe("Vibe");
	});

	it("also looks in ~/.opencode/bin", () => {
		const t = toolsInfo({
			path: "/usr/bin",
			home: "/home/u",
			installDir: "/x",
			exists: (p) => p === "/home/u/.opencode/bin/opencode",
		});
		expect(t.find((x) => x.tool === "opencode")!.installed).toBe(true);
	});
});

describe("tools outside the app's PATH", () => {
	const at = (...present: string[]) =>
		Object.fromEntries(
			toolsInfo({
				path: "/usr/bin",
				home: "/home/u",
				installDir: "/data dir/bin",
				exists: (p) => present.includes(p),
			}).map((t) => [t.tool, t.installed])
		);

	it("looks where Homebrew, pipx and Claude Code install", () => {
		expect(at("/home/u/.local/bin/vibe").vibe).toBe(true);
		expect(at("/opt/homebrew/bin/goose").goose).toBe(true);
		expect(at("/usr/local/bin/opencode").opencode).toBe(true);
		expect(at("/home/u/.claude/local/claude").claude).toBe(true);
	});

	it("counts galopin's own goose and Vibe, which `galopin launch` runs", () => {
		expect(at("/data dir/bin/galopin-goose/goose")).toMatchObject({ goose: true, vibe: false });
		expect(at("/data dir/bin/galopin-vibe/venv/bin/python")).toMatchObject({
			goose: false,
			vibe: true,
		});
	});

	it("says the paired engine is missing only for goose and Vibe", () => {
		const installDir = "/data dir/bin";
		const none = () => false;
		expect(engineInstalled({ engine: "vibe", installDir, exists: none })).toBe(false);
		expect(engineInstalled({ engine: "goose", installDir, exists: none })).toBe(false);
		expect(engineInstalled({ engine: "opencode", installDir, exists: none })).toBe(true);
		// a Vibe on PATH is not the one `galopin run` starts
		expect(
			engineInstalled({
				engine: "vibe",
				installDir,
				exists: (p) => p === "/usr/bin/vibe",
			})
		).toBe(false);
		expect(
			engineInstalled({
				engine: "vibe",
				installDir,
				env: { GALOPIN_VIBE_BIN: "/x/vibe-acp" },
				exists: none,
			})
		).toBe(true);
	});
});

describe("connectors and the browser", () => {
	const connect = "/ud/profiles/abc/galopin/browser.json";
	const appEntry = {
		command: "node",
		args: [
			"/g/runtime.mjs",
			"--state-dir",
			"/g",
			"--connect-file",
			connect,
			"--key-file",
			"/g/key",
		],
	};
	it("counts connectors without the browser entry", () => {
		const d = mkdtempSync(join(tmpdir(), "mcp-"));
		const f = join(d, "mcp.json");
		expect(mcpSummary(f)).toEqual({ connectors: 0, browser: "none" });
		writeFileSync(f, JSON.stringify({ mcpServers: { notes: {}, "cerea-browser": {}, files: {} } }));
		expect(mcpSummary(f)).toEqual({ connectors: 2, browser: "standalone", retired: true });
		writeFileSync(f, "{bad");
		expect(mcpSummary(f)).toEqual({ connectors: 0, browser: "none" });
		mkdirSync(join(d, "x"));
	});

	it("treats the Playwright engine's entry as the browser too, and the app's when it carries this connect file", () => {
		const d = mkdtempSync(join(tmpdir(), "mcp-"));
		const f = join(d, "mcp.json");
		const pw = {
			command: "/app/galopin",
			args: ["browser", "mcp-launch", "--connect-file", connect, "--state-dir", "/g"],
		};
		writeFileSync(f, JSON.stringify({ mcpServers: { notes: {}, "cerea-playwright": pw } }));
		expect(mcpSummary(f, connect)).toEqual({ connectors: 1, browser: "app", engine: "playwright" });
		// its own-profile launch (a standalone computer) is not the app's
		writeFileSync(
			f,
			JSON.stringify({
				mcpServers: {
					"cerea-playwright": { command: "node", args: ["cli.js", "--user-data-dir", "/g/p"] },
				},
			})
		);
		expect(mcpSummary(f, connect)).toEqual({
			connectors: 0,
			browser: "standalone",
			engine: "playwright",
		});
		// the retired runtime's entry is reported as retired: the app replaces it at start
		writeFileSync(f, JSON.stringify({ mcpServers: { "cerea-browser": appEntry } }));
		expect(mcpSummary(f, connect)).toEqual({ connectors: 0, browser: "app", retired: true });
	});

	it("reports the browser as the app's only when its connect file is this profile's", () => {
		expect(browserOwner(undefined, connect)).toBe("none");
		expect(browserOwner(appEntry, connect)).toBe("app");
		// the same file spelled another way
		expect(browserOwner(appEntry, "/ud/profiles/abc/galopin/../galopin/browser.json")).toBe("app");
		// another profile's connect file is not this profile's
		expect(browserOwner(appEntry, "/ud/profiles/def/galopin/browser.json")).toBe("standalone");
		// a standalone browser: no connect file at all
		expect(
			browserOwner({ command: "node", args: ["/g/runtime.mjs", "--state-dir", "/g"] }, connect)
		).toBe("standalone");
		expect(browserOwner({ command: "node" }, connect)).toBe("standalone");
		expect(browserOwner({ args: ["--connect-file"] }, connect)).toBe("standalone");
		// the app has no endpoint file for the profile yet: never claimed
		expect(browserOwner(appEntry, undefined)).toBe("standalone");
	});

	it("reads the owner from mcp.json for the given connect file", () => {
		const d = mkdtempSync(join(tmpdir(), "mcp-"));
		const f = join(d, "mcp.json");
		writeFileSync(f, JSON.stringify({ mcpServers: { notes: {}, "cerea-browser": appEntry } }));
		expect(mcpSummary(f, connect)).toEqual({ connectors: 1, browser: "app", retired: true });
		expect(mcpSummary(f, "/other/browser.json")).toEqual({
			connectors: 1,
			browser: "standalone",
			retired: true,
		});
	});
});

describe("sign-in state and the log", () => {
	const expired =
		"link: disconnected (getting access token: This machine's sign-in to the gateway expired or was revoked (invalid_grant). Sign in again with 'galopin auth login'); reconnecting in 25s";
	it("is expired when the newest word about it is the gateway's refusal, and ok again once it connects", () => {
		expect(signInState([])).toBe("ok");
		expect(signInState(["$ galopin run", expired])).toBe("expired");
		expect(signInState([expired, "link: connected to https://x"])).toBe("ok");
		expect(signInState(["link: connected", expired, expired.replace("25s", "50s")])).toBe(
			"expired"
		);
	});

	it("is revoked when galopin says the machine was removed in the /code panel", () => {
		const revoked =
			"This machine was revoked in the chat's /code panel, so its machine id is refused";
		expect(signInState(["$ galopin run", revoked])).toBe("revoked");
		expect(signInState([revoked, expired])).toBe("expired");
		expect(signInState([revoked, "link: connected to https://x"])).toBe("ok");
	});

	it("shows a repeated line once with a count, whatever the number in it", () => {
		const out = dedupeLog([
			expired,
			expired.replace("25s", "50s"),
			expired.replace("25s", "100s"),
			"link: connected",
			expired,
		]);
		expect(out).toHaveLength(3);
		expect(out[0].count).toBe(3);
		expect(out[0].text).toContain("100s");
		expect(out[1]).toEqual({ text: "link: connected", count: 1 });
		expect(out[2].count).toBe(1);
	});
});
