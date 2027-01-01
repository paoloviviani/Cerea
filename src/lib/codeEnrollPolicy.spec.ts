import { describe, expect, it } from "vitest";
import {
	advancedChangedCount,
	defaultPolicyChoices,
	policyFlagArgs,
	promisedPolicy,
	quoteShellArg,
	type EnrollPolicyChoices,
} from "./codeEnrollPolicy";
import { buildDockerCommand, buildEnrollCommand } from "./codeEnrollCommand";

const choose = (over: Partial<EnrollPolicyChoices>): EnrollPolicyChoices => ({
	...defaultPolicyChoices(),
	...over,
});
const flags = (over: Partial<EnrollPolicyChoices>) => policyFlagArgs(choose(over));
const DEFAULTS = ["--engine", "auto", "--default-group"];
const BASE = {
	origin: "https://cerea.example.org/chat",
	issuer: "https://idp.example.org",
	gatewayOrigin: "https://gateway.example.org",
};

/** What `enroll` now refuses or ignores (ADR 0180): the dialog never prints one. */
const GONE =
	/--(no-terminal|max-terminals|allow-terminal|no-command-shell|no-agent-tools|no-background-subagents|no-vibe-search|allow-project-config|no-default-file-deny)\b/;

describe("the dialog's defaults", () => {
	it("an untouched dialog names the engine and the default group, nothing else", () => {
		expect(policyFlagArgs(defaultPolicyChoices())).toEqual(DEFAULTS);
	});

	it("promises what a plain pairing writes (ADR 0180)", () => {
		expect(promisedPolicy(defaultPolicyChoices())).toEqual({
			workspaceRoots: [],
			allowFreeModels: false,
			fileDeny: [],
			terminal: "allowed",
			maxTerminals: 8,
			commandShell: "allowed",
			agentTools: "allowed",
			backgroundSubagents: "allowed",
			pairingRules: 2,
			opencodeBuiltinProviders: false,
		});
	});
});

describe("each control emits exactly its flag", () => {
	const cases: Array<[string, Partial<EnrollPolicyChoices>, string[]]> = [
		["goose", { engine: "goose" }, ["--engine", "goose", "--default-group"]],
		["Vibe", { engine: "vibe" }, ["--engine", "vibe", "--default-group"]],
		[
			"Force Pystino models off",
			{ allowOpencodeProvider: true },
			[...DEFAULTS, "--allow-opencode-provider"],
		],
		[
			"Force Pystino models off for goose, which has no providers of its own",
			{ engine: "goose", allowOpencodeProvider: true },
			["--engine", "goose", "--default-group"],
		],
		[
			"a named group, quoted, in place of the default",
			{ group: "R&D lab" },
			["--engine", "auto", "--group", "'R&D lab'"],
		],
		[
			"a workspace folder",
			{ workspaceRoots: ["/srv/work"] },
			[...DEFAULTS, "--workspace-root", "'/srv/work'"],
		],
		["a hidden file", { fileDeny: ["*.secret"] }, [...DEFAULTS, "--file-deny", "'*.secret'"]],
	];
	for (const [label, over, expected] of cases) {
		it(label, () => {
			expect(flags(over)).toEqual(expected);
		});
	}

	it("repeatable lists emit one flag per entry, in order, skipping blanks", () => {
		expect(flags({ workspaceRoots: ["/a", "  ", "/b"], fileDeny: ["", "x*", "y"] })).toEqual([
			...DEFAULTS,
			"--workspace-root",
			"'/a'",
			"--workspace-root",
			"'/b'",
			"--file-deny",
			"'x*'",
			"--file-deny",
			"'y'",
		]);
	});

	it("never prints a flag enroll refuses or ignores, in the native or the Docker command", () => {
		const everything = choose({
			engine: "vibe",
			allowOpencodeProvider: true,
			group: "g",
			workspaceRoots: ["/a"],
			fileDeny: ["x"],
		});
		for (const command of [
			buildEnrollCommand({ ...BASE, ...everything, installOpencode: true }),
			buildDockerCommand({ ...BASE, ...everything, version: "1.0.0" }),
		]) {
			expect(command).not.toMatch(GONE);
			expect(command).not.toMatch(/--limit|permission-|auto-accept/);
		}
	});
});

describe("the printed command and billing", () => {
	it("carries --default-group or --group, never both (enroll refuses the pair)", () => {
		const byDefault = buildEnrollCommand({ ...BASE });
		expect(byDefault).toContain("--default-group");
		expect(byDefault).not.toContain("--group ");
		const pinned = buildEnrollCommand({ ...BASE, group: "lab" });
		expect(pinned).toContain("--group 'lab'");
		expect(pinned).not.toContain("--default-group");
		expect(buildDockerCommand({ ...BASE, group: "lab", version: "1.0.0" })).toContain(
			"--group 'lab'"
		);
	});
});

describe("quoting", () => {
	it("a path with spaces reaches enroll as one argument", () => {
		expect(flags({ workspaceRoots: ["/home/me/my projects"] })).toEqual([
			...DEFAULTS,
			"--workspace-root",
			"'/home/me/my projects'",
		]);
	});

	it("a glob is quoted so the shell cannot expand it", () => {
		expect(flags({ fileDeny: ["*.pem", "config/prod?.yml", "[a-z]*"] })).toEqual([
			...DEFAULTS,
			"--file-deny",
			"'*.pem'",
			"--file-deny",
			"'config/prod?.yml'",
			"--file-deny",
			"'[a-z]*'",
		]);
	});

	it("an embedded single quote, a dollar and a backtick stay inert", () => {
		expect(quoteShellArg("it's")).toBe(`'it'"'"'s'`);
		expect(flags({ workspaceRoots: ["/a/$(rm -rf ~)/`x`"] })).toEqual([
			...DEFAULTS,
			"--workspace-root",
			"'/a/$(rm -rf ~)/`x`'",
		]);
	});

	it("quotes inside the whole printed command too, spaces and all", () => {
		const command = buildEnrollCommand({
			...BASE,
			...choose({ workspaceRoots: ["/home/me/my projects"], fileDeny: ["*.secret"] }),
		});
		expect(command).toContain(
			"  --workspace-root '/home/me/my projects' \\\n  --file-deny '*.secret'"
		);
	});

	it("trims stray spaces around a typed value, not inside it", () => {
		expect(flags({ workspaceRoots: ["  /a b  "] })).toEqual([
			...DEFAULTS,
			"--workspace-root",
			"'/a b'",
		]);
	});
});

describe("the Advanced summary's count", () => {
	it("counts what differs among the Advanced controls, not the engine", () => {
		expect(advancedChangedCount(defaultPolicyChoices())).toBe(0);
		expect(advancedChangedCount(choose({ engine: "vibe" }))).toBe(0);
		expect(
			advancedChangedCount(
				choose({
					group: "lab",
					allowOpencodeProvider: true,
					workspaceRoots: ["/a", "/b"],
					fileDeny: ["x"],
				})
			)
		).toBe(4);
	});

	it("a blank list entry does not count", () => {
		expect(advancedChangedCount(choose({ workspaceRoots: [" "], fileDeny: [""] }))).toBe(0);
	});
});
