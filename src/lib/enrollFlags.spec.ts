import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ENROLL_FLAGS } from "./enrollFlags";
import {
	FLAG_CONTROLS,
	defaultPolicyChoices,
	exposedFlags,
	policyFlagArgs,
} from "./codeEnrollPolicy";

/**
 * The dialog and `galopin enroll` must not drift: every flag enroll has is
 * classified, every exposed one has a control, and the dialog's defaults print
 * exactly what they should.
 *
 * `agent/packaging/enroll-flags.json` is the agent half's own classification
 * (a Go test there fails when `enroll` gains a flag it does not list). The
 * TypeScript copy is always checked against the flags `enroll.go` registers;
 * where that file exists (it lands with the agent branch) it is checked against
 * the file too: flags, the class table and defaults.
 */
const AGENT_DIR = fileURLToPath(new URL("../../agent/", import.meta.url));
const JSON_PATH = `${AGENT_DIR}packaging/enroll-flags.json`;

describe("enrollFlags (the TypeScript copy)", () => {
	it("every exposed flag has a dialog control, and every control is for an exposed flag", () => {
		expect(Object.keys(FLAG_CONTROLS).sort()).toEqual(exposedFlags().sort());
	});

	it("no flag is listed twice", () => {
		const names = ENROLL_FLAGS.map((flag) => flag.flag);
		expect(new Set(names).size).toBe(names.length);
	});

	it("`--allow-free-models` is gone from the table and from every control", () => {
		expect(ENROLL_FLAGS.map((flag) => flag.flag)).not.toContain("allow-free-models");
		expect(Object.keys(FLAG_CONTROLS)).not.toContain("allow-free-models");
	});

	it("`--allow-auto-accept` is gone from the table and from every control", () => {
		expect(ENROLL_FLAGS.map((flag) => flag.flag)).not.toContain("allow-auto-accept");
		expect(Object.keys(FLAG_CONTROLS)).not.toContain("allow-auto-accept");
	});

	it("the connection plumbing is deliberately not exposed", () => {
		const hidden = ENROLL_FLAGS.filter((flag) => !flag.exposed).map((flag) => flag.flag);
		for (const plumbing of [
			"cerea",
			"client-id",
			"creds",
			"device",
			"discover",
			"gateway",
			"issuer",
			"loopback",
			"output",
			"shim-port",
			"yes",
		]) {
			expect(hidden, plumbing).toContain(plumbing);
		}
	});

	it("the empty dialog emits the engine and the default group, and every flag it can print is exposed", () => {
		expect(policyFlagArgs(defaultPolicyChoices())).toEqual(["--engine", "auto", "--default-group"]);
		// The default group and a named one are exclusive, so it takes two dialogs to print all.
		const everything = ["", "lab"].flatMap((group) =>
			policyFlagArgs({
				engine: "vibe",
				allowOpencodeProvider: true,
				workspaceRoots: ["/a"],
				fileDeny: ["x"],
				group,
			})
				.filter((arg) => arg.startsWith("--"))
				.map((arg) => arg.slice(2))
		);
		expect([...new Set(everything)].sort()).toEqual(exposedFlags().sort());
	});
});

describe("against the agent", () => {
	it("matches the flags `enroll` registers (enroll.go), each classified exactly once", () => {
		const source = readFileSync(`${AGENT_DIR}enroll.go`, "utf8");
		const registered = [
			...source.matchAll(/fs\.(?:StringVar|BoolVar|IntVar|Var|Bool|String|Int)\([^"]*"([a-z-]+)"/g),
		].map((match) => match[1]);
		// The retired flags still parse (they warn that they do nothing), so they are registered
		// but classified nowhere: `--limit` (ADR 0109) like `--allow-auto-accept` and
		// `--allow-free-models`.
		// Retired (the agent's file says which): enroll still registers them, to ignore or refuse.
		const tolerated = new Set([
			"allow-auto-accept",
			"allow-free-models",
			"limit",
			"allow-terminal",
			"allow-command-shell",
			"allow-background-subagents",
			"allow-project-config",
			"max-terminals",
			"no-terminal",
			"no-command-shell",
			"no-agent-tools",
			"no-background-subagents",
			"no-vibe-search",
			"no-default-file-deny",
		]);
		const policyRegistered = registered.filter((name) => !tolerated.has(name)).sort();
		expect(policyRegistered).toEqual(ENROLL_FLAGS.map((flag) => flag.flag).sort());
	});

	it.skipIf(!existsSync(JSON_PATH))(
		"equals agent/packaging/enroll-flags.json, flag for flag (retired flags aside), and its flag table",
		() => {
			const file = JSON.parse(readFileSync(JSON_PATH, "utf8")) as {
				flags: Array<{
					flag: string;
					kind: string;
					default: unknown;
					exposed: boolean;
					retired?: boolean;
				}>;
				dialogOnly: Array<{ control: string; exposed: boolean }>;
			};
			const live = file.flags.filter((flag) => !flag.retired);
			expect(live.map((flag) => flag.flag).sort()).toEqual(
				ENROLL_FLAGS.map((flag) => flag.flag).sort()
			);
			for (const flag of ENROLL_FLAGS) {
				const theirs = live.find((candidate) => candidate.flag === flag.flag);
				expect(theirs?.exposed, `${flag.flag} exposed`).toBe(flag.exposed);
				expect(theirs?.kind, `${flag.flag} kind`).toBe(flag.kind);
				expect(theirs?.default, `${flag.flag} default`).toEqual(flag.default);
			}
			// The retired flags stay unexposed in their file, and have no control here.
			for (const name of ["allow-auto-accept", "allow-free-models"]) {
				expect(file.flags.find((flag) => flag.flag === name)?.exposed ?? false, name).toBe(false);
			}
			// The one control that is not an enroll flag: it must be on the dialog.
			expect(file.dialogOnly.map((row) => row.control)).toEqual(["install-opencode"]);
		}
	);
});
