import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
	buildConnectorsCommands,
	buildDockerCommand,
	buildDockerDetachedCommand,
	buildDockerDetachedUndo,
	KEEP_RUNNING_INSTALL,
	KEEP_RUNNING_LINGER,
	KEEP_RUNNING_UNINSTALL,
	buildEnrollCommand,
	cleanContainerName,
	GALOPIN_IMAGE,
	quoteShellArg,
	DEFAULT_CODE_CLIENT_ID,
	GALOPIN_BIN,
	OPENCODE_VERSION,
} from "./codeEnrollCommand";
import { OPENCODE_SHA256 } from "./opencodeVersion";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BASE_OPTIONS = {
	origin: "https://cerea.example.org/chat",
	issuer: "https://idp.example.org",
	gatewayOrigin: "https://gateway.example.org",
};

describe("buildEnrollCommand", () => {
	it("chains install, enroll and run, one step and one flag per line, default client id omitted", () => {
		const command = buildEnrollCommand(BASE_OPTIONS);

		// The dialog ticks "Bill to my default group" by default, so the
		// printed command carries --default-group even untouched (enroll's
		// own default stays off; the divergence is the dialog's, pinned in
		// codeEnrollPolicy.spec.ts).
		expect(command).toBe(
			[
				"curl -fsSL 'https://cerea.example.org/chat/galopin/install.sh' | sh &&",
				`${GALOPIN_BIN} enroll \\`,
				"  --cerea 'https://cerea.example.org/chat' \\",
				"  --default-group &&",
				`${GALOPIN_BIN} run`,
			].join("\n")
		);
	});

	it("shows --device in the long form when the deployment fixes the device flow, never in the short one", () => {
		const device = { ...BASE_OPTIONS, flow: "device" as const };
		expect(buildEnrollCommand(device)).not.toContain("--device");
		expect(buildEnrollCommand({ ...device, explicit: true })).toContain("--device");
		expect(buildEnrollCommand({ ...BASE_OPTIONS, flow: "auto", explicit: true })).not.toMatch(
			/--device|--loopback/
		);
		expect(
			buildConnectorsCommands({ origin: "https://c.example", issuer: "https://i", flow: "device" })
				.enrollExplicit
		).toContain("--device");
	});

	it("is short by default: no issuer, gateway or client id, the binary asks this Cerea", () => {
		const command = buildEnrollCommand({ ...BASE_OPTIONS, clientId: "custom-client" });
		expect(command).not.toMatch(/--issuer|--gateway|--client-id/);
		expect(command).toContain("--cerea 'https://cerea.example.org/chat'");
	});

	it("spells the deployment's facts out when explicit, for an older galopin", () => {
		const command = buildEnrollCommand({
			...BASE_OPTIONS,
			clientId: "custom-client",
			explicit: true,
		});
		expect(command).toContain("--issuer 'https://idp.example.org' \\");
		expect(command).toContain("--gateway 'https://gateway.example.org' \\");
		expect(command).toContain("--client-id 'custom-client'");
	});

	it("invokes the binary by its installed path, not a bare name", () => {
		// A fresh machine has ~/.local/bin off PATH in the installing shell;
		// a bare `galopin` fails with "command not found" between the &&s.
		const command = buildEnrollCommand(BASE_OPTIONS);

		expect(GALOPIN_BIN).toBe("~/.local/bin/galopin");
		expect(command).not.toMatch(/(^|\n| )galopin /);
	});

	it("has the served installer install the pinned opencode only when asked, never opencode.ai's script", () => {
		const off = buildEnrollCommand(BASE_OPTIONS);
		const on = buildEnrollCommand({ ...BASE_OPTIONS, installOpencode: true });

		expect(off).not.toContain("--with-opencode");
		expect(on).toContain("install.sh' | sh -s -- --with-opencode &&\n");
		expect(on).not.toContain("opencode.ai");
	});

	it("never prints --allow-auto-accept: the selector replaced it", () => {
		const command = buildEnrollCommand({ ...BASE_OPTIONS });
		expect(command).not.toContain("auto-accept");
	});

	it("omits --client-id when it equals the CLI's own default, explicitly", () => {
		const command = buildEnrollCommand({ ...BASE_OPTIONS, clientId: DEFAULT_CODE_CLIENT_ID });
		expect(command).not.toContain("--client-id");
	});

	it("prints --client-id only when it differs from the default", () => {
		const command = buildEnrollCommand({
			...BASE_OPTIONS,
			clientId: "custom-client",
			explicit: true,
		});
		expect(command).toContain("--client-id 'custom-client'");
	});

	it("treats a blank client id as the default (also omitted)", () => {
		const command = buildEnrollCommand({ ...BASE_OPTIONS, clientId: "   " });
		expect(command).not.toContain("--client-id");
	});

	it("with keepBilling names no payer, so a computer paired before keeps its own", () => {
		const command = buildEnrollCommand({ ...BASE_OPTIONS, keepBilling: true });
		expect(command).not.toContain("group");
		expect(command).toContain("--cerea");
	});

	it("a named group prints --group for it, on its own line, in place of --default-group", () => {
		const command = buildEnrollCommand({ ...BASE_OPTIONS, group: "lab" });
		expect(command).toContain(
			`  --cerea 'https://cerea.example.org/chat' \\\n  --group 'lab' &&\n${GALOPIN_BIN} run`
		);
		expect(command).not.toContain("--default-group");
	});

	it("a value stays on its flag's line: a custom client id, then the next flag", () => {
		const command = buildEnrollCommand({
			...BASE_OPTIONS,
			clientId: "custom-client",
			allowOpencodeProvider: true,
			explicit: true,
		});
		expect(command).toContain(
			"  --client-id 'custom-client' \\\n  --default-group \\\n  --allow-opencode-provider"
		);
	});

	it("parses as one POSIX command list: every line but the last continues", () => {
		const lines = buildEnrollCommand({ ...BASE_OPTIONS, installOpencode: true }).split("\n");
		for (const line of lines.slice(0, -1)) expect(line).toMatch(/( \\| &&)$/);
		expect(lines.at(-1)).toBe(`${GALOPIN_BIN} run`);
	});

	it("strips a trailing slash from origin before use", () => {
		const command = buildEnrollCommand({
			...BASE_OPTIONS,
			origin: "https://cerea.example.org/chat/",
		});
		expect(command).toContain("'https://cerea.example.org/chat/galopin/install.sh'");
		expect(command).toContain("--cerea 'https://cerea.example.org/chat'");
	});
});

describe("quoteShellArg", () => {
	it("wraps a plain value in single quotes", () => {
		expect(quoteShellArg("https://example.org")).toBe("'https://example.org'");
	});

	it("defensively escapes an embedded single quote", () => {
		expect(quoteShellArg("it's-a-client")).toBe(`'it'"'"'s-a-client'`);
	});

	it("keeps a value with shell metacharacters inert once quoted", () => {
		const dangerous = "$(rm -rf /); echo pwned";
		const quoted = buildEnrollCommand({
			...BASE_OPTIONS,
			gatewayOrigin: dangerous,
			explicit: true,
		});
		expect(quoted).toContain(`--gateway ${quoteShellArg(dangerous)}`);
		// no unquoted occurrence of the raw payload
		expect(quoted).not.toContain(`--gateway ${dangerous}`);
	});
});

describe("the goose engine", () => {
	it("installs galopin and the pinned goose in one go and enrolls with --engine goose", () => {
		const command = buildEnrollCommand({ ...BASE_OPTIONS, engine: "goose", installOpencode: true });
		expect(command).toContain(
			"curl -fsSL 'https://cerea.example.org/chat/galopin/install.sh' | sh -s -- --engine goose &&"
		);
		// The opencode install line is not wanted with goose, even when ticked.
		expect(command).not.toContain("--with-opencode");
		expect(command).toContain("  --engine goose \\\n");
	});

	it("Mistral Vibe: the installer is asked for it and enroll gets --engine vibe", () => {
		const command = buildEnrollCommand({ ...BASE_OPTIONS, engine: "vibe", installOpencode: true });
		expect(command).toContain(
			"curl -fsSL 'https://cerea.example.org/chat/galopin/install.sh' | sh -s -- --engine vibe &&"
		);
		expect(command).not.toContain("--with-opencode");
		expect(command).toContain("  --engine vibe \\\n");
	});

	it("names opencode too, to the installer and to enroll: a computer paired before with another engine would keep it", () => {
		const command = buildEnrollCommand({ ...BASE_OPTIONS, engine: "opencode" });
		expect(command).toContain("install.sh' | sh -s -- --engine opencode &&");
		expect(command).toContain("  --engine opencode \\\n");
		expect(
			buildEnrollCommand({ ...BASE_OPTIONS, engine: "opencode", installOpencode: true })
		).toContain("install.sh' | sh -s -- --engine opencode --with-opencode &&");
	});

	it("asks for the computer's own agents with auto, and installs nothing by flag", () => {
		const options = { ...BASE_OPTIONS, engine: "auto" as const, installOpencode: true };
		const command = buildEnrollCommand(options);
		expect(command).toContain("install.sh' | sh -s -- --engine auto &&");
		expect(command).toContain("  --engine auto \\\n");
		// The explicit form is for an older galopin, which knows no `auto`.
		const older = buildEnrollCommand({ ...options, explicit: true });
		expect(older).toContain("sh -s -- --engine opencode --with-opencode &&");
		expect(older).not.toContain("auto");
	});

	it("names no engine when nobody chose one, so the computer keeps its own", () => {
		expect(buildEnrollCommand(BASE_OPTIONS)).not.toContain("--engine");
	});
});

describe("the pinned opencode release", () => {
	it("is the one in agent/packaging/opencode-version, which galopin reports and CI tests", () => {
		const pinned = readFileSync(
			fileURLToPath(new URL("../../agent/packaging/opencode-version", import.meta.url)),
			"utf8"
		);
		expect(pinned).toMatch(/^\d+\.\d+\.\d+\n$/);
		expect(OPENCODE_VERSION).toBe(pinned.trim());
	});
});

describe("the pinned opencode archives' checksums", () => {
	it("are the ones in agent/packaging/opencode-sha256", () => {
		const file = new Map(
			readFileSync(
				fileURLToPath(new URL("../../agent/packaging/opencode-sha256", import.meta.url)),
				"utf8"
			)
				.trim()
				.split("\n")
				.map((line) => {
					const [sum, name] = line.split(/\s+/);
					return [name, sum] as const;
				})
		);
		expect(Object.fromEntries(file)).toEqual(OPENCODE_SHA256);
		expect([...file.keys()].sort()).toEqual([
			"opencode-darwin-arm64.zip",
			"opencode-darwin-x64-baseline.zip",
			"opencode-darwin-x64.zip",
			"opencode-linux-arm64-musl.tar.gz",
			"opencode-linux-arm64.tar.gz",
			"opencode-linux-x64-baseline-musl.tar.gz",
			"opencode-linux-x64-baseline.tar.gz",
			"opencode-linux-x64-musl.tar.gz",
			"opencode-linux-x64.tar.gz",
		]);
		for (const sum of file.values()) expect(sum).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("buildDockerCommand", () => {
	const DOCKER = { ...BASE_OPTIONS, version: "0.49.1" };

	it("is one docker run: the image of this release, then start and the enroll flags", () => {
		expect(buildDockerCommand(DOCKER)).toBe(
			[
				"docker run -it --rm \\",
				"  --hostname sandbox \\",
				'  -v "$PWD":/workspace \\',
				"  ghcr.io/paoloviviani/galopin:0.49.1 \\",
				"  start \\",
				"  --issuer 'https://idp.example.org' \\",
				"  --gateway 'https://gateway.example.org' \\",
				"  --cerea 'https://cerea.example.org/chat' \\",
				"  --engine opencode \\",
				"  --default-group",
			].join("\n")
		);
		expect(GALOPIN_IMAGE).toBe("ghcr.io/paoloviviani/galopin");
	});

	it("prints exactly the flags the native enroll prints, whatever is chosen", () => {
		const choices = {
			...BASE_OPTIONS,
			engine: "opencode" as const,
			clientId: "my-client",
			allowOpencodeProvider: true,
			group: "lab",
			workspaceRoots: ["/my projects/*"],
			fileDeny: ["**/.env"],
		};
		const flagsOf = (text: string, marker: string) =>
			text
				.split(marker)[1]
				.split(/ &&\n|$/)[0]
				.replace(/ \\\n {2}/g, " ")
				.trim();
		const native = flagsOf(buildEnrollCommand({ ...choices, explicit: true }), "galopin enroll");
		const docker = flagsOf(buildDockerCommand({ ...choices, version: "1.2.3" }), "  start");
		expect(docker).toBe(native);
		expect(docker).toContain("--workspace-root '/my projects/*'");
		expect(docker).toContain("--client-id 'my-client'");
	});

	it("has no install step, no opencode install and never the goose engine", () => {
		const command = buildDockerCommand({ ...DOCKER, engine: "goose", installOpencode: true });
		expect(command).not.toContain("install.sh");
		expect(command).not.toContain("--with-opencode");
		expect(command).toContain("  --engine opencode \\\n");
		expect(command).not.toContain("goose");
		expect(command).not.toContain("galopin run");
	});

	it("names the computer and, only when asked, keeps the pairing in a volume of that name", () => {
		expect(buildDockerCommand({ ...DOCKER, name: "Build Box 2" })).toContain(
			"--hostname build-box-2"
		);
		expect(buildDockerCommand({ ...DOCKER, name: "Build Box 2" })).not.toContain("-v galopin-");
		const kept = buildDockerCommand({ ...DOCKER, name: "build", keepPairing: true });
		expect(kept).toContain("  -v galopin-build:/home/galopin \\\n");
		expect(kept.indexOf("galopin-build:/home/galopin")).toBeGreaterThan(
			kept.indexOf("--hostname build")
		);
		expect(kept.indexOf("galopin-build:/home/galopin")).toBeLessThan(kept.indexOf(GALOPIN_IMAGE));
	});

	it("takes the tag from the version it is given", () => {
		expect(buildDockerCommand({ ...DOCKER, version: "1.2.3" })).toContain(
			`${GALOPIN_IMAGE}:1.2.3 `
		);
	});
});

describe("buildDockerCommand, read by a real shell", () => {
	/** The arguments bash gives `docker`, one per line, for a command text. */
	function argvOf(command: string): string[] {
		const script = `docker() { printf '%s\\n' "$@"; }\n${command}\n`;
		execFileSync("bash", ["-n"], { input: script });
		return execFileSync("bash", ["-c", script], { env: { PWD: "/proj" }, encoding: "utf8" })
			.split("\n")
			.slice(0, -1);
	}

	it("is valid shell, and the flags reach the image's `start` as single arguments", () => {
		const argv = argvOf(
			buildDockerCommand({
				...BASE_OPTIONS,
				version: "1.2.3",
				name: "Lab Box",
				keepPairing: true,
				workspaceRoots: ["/my projects/*"],
				fileDeny: ["**/.env"],
			})
		);
		expect(argv).toEqual([
			"run",
			"-it",
			"--rm",
			"--hostname",
			"lab-box",
			"-v",
			"galopin-lab-box:/home/galopin",
			"-v",
			expect.stringMatching(/:\/workspace$/),
			`${GALOPIN_IMAGE}:1.2.3`,
			"start",
			"--issuer",
			"https://idp.example.org",
			"--gateway",
			"https://gateway.example.org",
			"--cerea",
			"https://cerea.example.org/chat",
			"--engine",
			"opencode",
			"--default-group",
			"--workspace-root",
			"/my projects/*",
			"--file-deny",
			"**/.env",
		]);
	});
});

describe("cleanContainerName", () => {
	it("keeps a good name, lower-cases, and turns anything else into single hyphens", () => {
		expect(cleanContainerName("ci-box")).toBe("ci-box");
		expect(cleanContainerName("My Laptop_2")).toBe("my-laptop-2");
		expect(cleanContainerName("  --a..b--  ")).toBe("a-b");
	});
	it("falls back to the default when nothing usable is left, and stays within 63 characters", () => {
		expect(cleanContainerName("")).toBe("sandbox");
		expect(cleanContainerName("***")).toBe("sandbox");
		expect(cleanContainerName("é ü")).toBe("sandbox");
		expect(cleanContainerName("a".repeat(100))).toHaveLength(63);
		expect(cleanContainerName("a".repeat(62) + "-b")).toBe("a".repeat(62));
	});
	it("never lets a shell metacharacter through", () => {
		expect(cleanContainerName("x; rm -rf /")).toBe("x-rm-rf");
		expect(cleanContainerName("$(id)")).toBe("id");
	});
});

describe("keeping it running", () => {
	it("prints the detached Docker form: -d, a restart policy, the pairing volume, no --rm or -it", () => {
		const cmd = buildDockerDetachedCommand({ version: "1.2.3", name: "My Box" });
		expect(cmd).toContain("docker run -d --restart unless-stopped");
		expect(cmd).toContain("--name galopin-my-box");
		expect(cmd).toContain("-v galopin-my-box:/home/galopin");
		expect(cmd).toContain(`${GALOPIN_IMAGE}:1.2.3`);
		expect(cmd.endsWith(`${GALOPIN_IMAGE}:1.2.3`)).toBe(true);
		expect(cmd).not.toMatch(/--rm|-it\b|--cerea|\sstart$/);
		expect(buildDockerDetachedUndo("My Box")).toBe("docker rm -f galopin-my-box");
	});

	it("names the service commands by the installer's full path", () => {
		expect(KEEP_RUNNING_INSTALL).toBe("~/.local/bin/galopin service install");
		expect(KEEP_RUNNING_UNINSTALL).toBe("~/.local/bin/galopin service uninstall");
		expect(KEEP_RUNNING_LINGER).toBe('loginctl enable-linger "$USER"');
	});
});

describe("a pairing code", () => {
	const code = `cerea_pc_${"a".repeat(43)}`;
	const opts = {
		origin: "https://chat.example",
		issuer: "https://issuer.example",
		gatewayOrigin: "https://gw.example",
		pairingCode: code,
	};

	it("is a variable of the enroll step only, never a flag", () => {
		for (const explicit of [false, true]) {
			const [install, enroll, run] = buildEnrollCommand({ ...opts, explicit }).split(" &&\n");
			expect(enroll.startsWith(`GALOPIN_PAIR_CODE='${code}' \\\n~/.local/bin/galopin enroll`)).toBe(
				true
			);
			expect(`${install}${run}`).not.toContain(code);
			expect(enroll.split(code)).toHaveLength(2);
		}
	});

	it("reaches the container by name", () => {
		const command = buildDockerCommand({ ...opts, version: "1.0.0" });
		expect(command.startsWith(`GALOPIN_PAIR_CODE='${code}' docker run -it --rm`)).toBe(true);
		expect(command).toContain("-e GALOPIN_PAIR_CODE \\\n");
		expect(command.split(code)).toHaveLength(2);
	});
});
