import { describe, expect, it } from "vitest";
import {
	enrollArgs,
	galopinConfigDir,
	serviceArgs,
	setupArgs,
	terminalCommand,
	withCreds,
} from "../src/main/galopinArgs.ts";

describe("galopin command lines", () => {
	const addr = "https://cerea.example.org/chat";
	it("passes no sign-in flag on Automatic, so galopin's own auto rule (device on GitLab) applies", () => {
		for (const o of [
			{ agent: true },
			{ agent: true, flow: "auto" as const },
			{ agent: false, flow: "auto" as const },
		]) {
			const a = enrollArgs(addr, o);
			expect(a).not.toContain("--device");
			expect(a).not.toContain("--loopback");
		}
		// only an explicit pick becomes a flag
		expect(enrollArgs(addr, { agent: true, flow: "loopback" })).toContain("--loopback");
		expect(enrollArgs(addr, { agent: true, flow: "device" })).toContain("--device");
	});

	it("pairs connectors-only by default", () => {
		expect(enrollArgs(addr, { agent: false })).toEqual([
			"enroll",
			"--cerea",
			addr,
			"--connectors-only",
		]);
		expect(enrollArgs(addr, { agent: false, flow: "device" })).toContain("--device");
	});

	it("maps the Pair dialog's options for a coding-agent computer", () => {
		const a = enrollArgs(addr, {
			agent: true,
			engine: "goose",
			defaultGroup: true,
			noTerminal: true,
			allowFileWrite: true,
			workspaceRoots: ["/work/a"],
		});
		expect(a).toEqual([
			"enroll",
			"--cerea",
			addr,
			"--engine",
			"goose",
			"--default-group",
			"--no-terminal",
			"--allow-file-write",
			"--workspace-root",
			"/work/a",
		]);
		expect(enrollArgs(addr, { agent: true })).not.toContain("--connectors-only");
	});

	it("never passes --yes: galopin's own confirmations stay", () => {
		expect(enrollArgs(addr, { agent: true, defaultGroup: true })).not.toContain("--yes");
	});

	it("builds setup and service commands", () => {
		expect(setupArgs("claude", true, false)).toEqual(["setup", "claude", "--remove"]);
		expect(setupArgs("claude", false, true)).toEqual(["setup", "claude", "--default"]);
		expect(serviceArgs("install")).toEqual(["service", "install"]);
	});

	it("finds galopin's config directory like Go does", () => {
		expect(galopinConfigDir({ HOME: "/h" }, "linux", "/h")).toBe("/h/.config/galopin");
		expect(galopinConfigDir({ HOME: "/h", XDG_CONFIG_HOME: "/x" }, "linux", "/h")).toBe(
			"/x/galopin"
		);
		expect(galopinConfigDir({ HOME: "/h" }, "darwin", "/h")).toBe(
			"/h/Library/Application Support/galopin"
		);
	});

	it("quotes everything handed to a terminal", () => {
		const t = terminalCommand(
			"linux",
			["/opt/g'x/galopin", "launch", "claude"],
			"/my dir/$(x)",
			(b) => b === "xterm"
		)!;
		expect(t.command).toBe("xterm");
		const line = t.args.at(-1)!;
		expect(line).toContain("cd '/my dir/$(x)' && '/opt/g'\\''x/galopin' 'launch' 'claude'");
		expect(terminalCommand("linux", ["g"], "/", () => false)).toBeUndefined();
		const mac = terminalCommand(
			"darwin",
			["/Applications/Cerea.app/galopin", "launch", "claude"],
			"/Users/a b",
			() => true
		)!;
		expect(mac.command).toBe("osascript");
		expect(mac.args.join(" ")).toContain("do script");
	});

	it("points a command at a profile's own galopin directory, and leaves the default profile's commands alone", () => {
		const c = "/ud/profiles/abc/galopin/credentials.json";
		expect(withCreds(["status"], undefined)).toEqual(["status"]);
		expect(withCreds(["status"], c)).toEqual(["status", "--creds", c]);
		expect(withCreds(["run"], c)).toEqual(["run", "--creds", c]);
		expect(withCreds(["enroll", "--cerea", "https://x"], c)).toEqual([
			"enroll",
			"--creds",
			c,
			"--cerea",
			"https://x",
		]);
		expect(withCreds(["browser", "setup", "--connect-file", "/f"], c)).toEqual([
			"browser",
			"setup",
			"--creds",
			c,
			"--connect-file",
			"/f",
		]);
		expect(withCreds(["launch", "claude"], c)).toEqual(["launch", "claude", "--creds", c]);
		// a service takes run flags after --
		expect(withCreds(["service", "install"], c)).toEqual([
			"service",
			"install",
			"--",
			"--creds",
			c,
		]);
		expect(withCreds(["service", "uninstall"], c)).toEqual(["service", "uninstall"]);
		// setup's shims follow galopin's default pairing; only --desktop takes --creds
		expect(withCreds(["setup", "claude", "--remove"], c)).toEqual(["setup", "claude", "--remove"]);
		expect(withCreds(["setup", "goose", "--desktop"], c)).toEqual([
			"setup",
			"goose",
			"--creds",
			c,
			"--desktop",
		]);
	});
});
