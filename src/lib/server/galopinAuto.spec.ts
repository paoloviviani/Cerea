import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/config.ts", () => ({ config: { GALOPIN_DIST_DIR: "", PUBLIC_ORIGIN: "" } }));

const { renderInstallScript } = await import("./galopinDist");

const script = renderInstallScript("https://cerea.example/chat", { enrollReady: true });
const bare = "  galopin enroll --cerea https://cerea.example/chat";

describe("install.sh --engine auto", () => {
	let home: string;
	// What any of the three prints that says it is that agent.
	const help = "echo opencode, Mistral Vibe, an ACP agent";
	const exe = (path: string, body = help) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	};

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "galopin-auto-"));
		// curl -fsSL -o FILE URL: a stand-in for galopin, and the SHA256SUMS that match it.
		// Whatever else is downloaded fails its recorded checksum.
		exe(
			join(home, "fake", "curl"),
			`case "$4" in
	*/SHA256SUMS) for n in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do
		printf '%s  galopin-%s\\n' "$(printf fake | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d ' ' -f 1)" "$n"
	done >"$3" ;;
	*) printf fake >"$3" ;;
esac`
		);
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	const install = (args: string[], extra: Record<string, string> = {}) =>
		spawnSync("sh", ["-s", "--", ...args], {
			input: script,
			env: {
				// Only the system's own tools: an agent of this machine's must not count.
				PATH: `${join(home, "fake")}:/usr/bin:/bin`,
				HOME: home,
				TMPDIR: home,
				GALOPIN_INSTALL_DIR: join(home, "bin"),
				GALOPIN_SYSTEM_BINS: join(home, "system"),
				GALOPIN_CONTAINER_FILE: join(home, "container"),
				...extra,
			},
			encoding: "utf8",
		});

	it("installs opencode when no coding agent is there", () => {
		const run = install(["--engine", "auto"]);
		expect(run.stderr).toContain("checksum mismatch for opencode-");
		expect(run.status).not.toBe(0);
	});

	it.each([
		[".local/bin/vibe-acp"],
		[".opencode/bin/opencode"],
		["system/goose"],
		["fake/goose"],
		["bin/galopin-goose/goose"],
		["bin/galopin-vibe/venv/bin/vibe-acp"],
	])("installs no agent when there is one at %s", (path) => {
		exe(join(home, path));
		const run = install(["--engine", "auto"]);
		expect(run.stderr).toBe("");
		expect(run.status).toBe(0);
		expect(run.stdout).toContain("already installed here");
		expect(run.stdout.split("\n")).toContain(`${bare} --engine auto`);
		expect(existsSync(join(home, "bin", "galopin"))).toBe(true);
	});

	it("does not take another program named goose for the agent", () => {
		exe(join(home, "system", "goose"), "echo 'goose [OPTIONS] DRIVER DBSTRING COMMAND'");
		const run = install(["--engine", "auto"]);
		expect(run.stderr).toContain("checksum mismatch for opencode-");
	});

	it("ignores the user's own goose and Vibe in a container", () => {
		exe(join(home, "system", "goose"));
		exe(join(home, "system", "vibe-acp"));
		writeFileSync(join(home, "container"), "");
		const run = install(["--engine", "auto"]);
		expect(run.stderr).toContain("checksum mismatch for opencode-");
	});

	it("still installs opencode when --with-opencode asks for it", () => {
		exe(join(home, "system", "goose"));
		const run = install(["--engine", "auto", "--with-opencode"]);
		expect(run.stderr).toContain("checksum mismatch for opencode-");
	});
});
