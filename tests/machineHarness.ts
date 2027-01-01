/**
 * Runs a real machine for the /code e2e: the `galopin` binary, built from
 * this repository's own `agent/`, which supervises a real `opencode serve`
 * whose only provider is the hermetic mock-openai, and dials the app's
 * `/api/v2/code/machine` with a token minted by the mock issuer. Nothing in
 * the chain between the browser and opencode is stubbed; only the LLM and
 * the IdP are.
 *
 * The binary comes from `GALOPIN_BIN`, or is built once per run from
 * `agent/` in this checkout.
 */
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { Db, ObjectId } from "mongodb";
import { E2E_APP_URL, MOCK_OIDC_ISSUER, MOCK_OPENAI_BASE_URL } from "./fixtures.ts";
import { stopTree, sweepStaleRunProcesses } from "./e2eProc.ts";
import { startStandInApp, type StandInApp } from "./standInApp.ts";

const AGENT_SRC = fileURLToPath(new URL("../agent", import.meta.url));
const GO =
	process.env.GO_BIN ?? (existsSync("/usr/local/go/bin/go") ? "/usr/local/go/bin/go" : "go");

/** The gateway provider id: the agent's free-model filter only admits `pystino/*`. */
export const MACHINE_MODEL = "pystino/mock-model";

/**
 * Everything the real-machine specs write (the built binary, machine roots,
 * galopin's and opencode's TMPDIR) lives on disk under ~/.cache/galopin-e2e,
 * never in /tmp: /tmp may be tmpfs, and opencode (a Bun binary) extracts
 * ~5 MB of native libraries into TMPDIR on every start and never removes
 * them. Each worker process gets its own `run-<pid>` dir, removed when it
 * exits; dirs left by a worker that was killed are swept on the next run.
 */
export const E2E_CACHE_ROOT = join(homedir(), ".cache", "galopin-e2e");
let scratchDir: string | null = null;

export function e2eScratch(): string {
	if (scratchDir) return scratchDir;
	mkdirSync(E2E_CACHE_ROOT, { recursive: true });
	for (const name of readdirSync(E2E_CACHE_ROOT)) {
		const pid = /^run-(\d+)$/.exec(name)?.[1];
		if (pid && !processAlive(Number(pid))) {
			rmSync(join(E2E_CACHE_ROOT, name), { recursive: true, force: true });
		}
	}
	// ...plus their processes: a killed worker's galopin may be gone while
	// its opencode child spins on (matched by run dir only, never by name).
	sweepStaleRunProcesses(E2E_CACHE_ROOT);
	const dir = join(E2E_CACHE_ROOT, `run-${process.pid}`);
	mkdirSync(dir, { recursive: true });
	process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
	scratchDir = dir;
	return dir;
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

let builtBinary: string | null = null;

export function agentBinary(): string {
	if (process.env.GALOPIN_BIN) return process.env.GALOPIN_BIN;
	if (builtBinary) return builtBinary;
	const out = join(e2eScratch(), "galopin");
	execFileSync(GO, ["build", "-o", out, "."], { cwd: AGENT_SRC, stdio: "pipe" });
	builtBinary = out;
	return out;
}

/**
 * Builds the agent without blocking the event loop. While it is blocked, `fetch` does not notice
 * that a server has closed an idle connection, and the next call on it fails with "other side closed".
 */
async function buildAgent(): Promise<void> {
	if (process.env.GALOPIN_BIN || builtBinary) return;
	const out = join(e2eScratch(), "galopin");
	await promisify(execFile)(GO, ["build", "-o", out, "."], { cwd: AGENT_SRC });
	builtBinary = out;
}

export function opencodeAvailable(): boolean {
	try {
		execFileSync("opencode", ["--version"], { stdio: "pipe" });
		return true;
	} catch {
		return false;
	}
}

/** A signed-in user: the /code surface refuses anonymous sessions. */
export async function seedUser(db: Db, sessionId: string, sub: string): Promise<ObjectId> {
	const now = new Date();
	const { insertedId } = await db.collection("users").insertOne({
		name: "E2E Coder",
		username: "e2e-coder",
		hfUserId: sub,
		avatarUrl: undefined,
		createdAt: now,
		updatedAt: now,
	});
	await db.collection("sessions").insertOne({
		sessionId,
		userId: insertedId,
		expiresAt: new Date(now.getTime() + 24 * 3600 * 1000),
		createdAt: now,
		updatedAt: now,
		// A freshly seeded session stands in for someone who "just signed
		// in" — the terminal's step-up rule (ADR 0090 D6) reads this, and
		// a session with none of its own counts as stale (never exempt),
		// which would otherwise send every e2e terminal test through a
		// real login redirect instead of minting a ticket.
		authTime: now,
	});
	// A signed-in person's settings are keyed by userId, not sessionId (authCondition):
	// move the fixture's welcome-dismissed settings over, or the modal inerts the app.
	await db.collection("settings").updateOne({ sessionId }, { $set: { userId: insertedId } });
	return insertedId;
}

/** The user's own shell on the computer. */
export interface Terminal {
	home: string;
	workspace: string;
	env: NodeJS.ProcessEnv;
}

export interface Machine {
	name: string;
	root: string;
	/** A git-initialised directory the test registers as a workspace. */
	workspace: string;
	refreshToken: string;
	terminal: Terminal;
	logs(): string;
	restart(): Promise<void>;
	stop(): Promise<void>;
}

/**
 * The machine's permission policy (`policy.json` `permission`, what `enroll`'s
 * `--permission-max` / `--permission-rule` write).
 */
export interface MachinePermission {
	/**
	 * The ceiling: the most a key may ever be. The default is what a fresh
	 * `enroll` writes — `bash` and `session_spawn` at "ask" — so a harness
	 * machine behaves like an enrolled one: bash asks under every setting, and
	 * the card offers no Always on it. A key left out is uncapped:
	 * pass `{ session_spawn: "ask" }` to open bash, or `{}` to cap nothing.
	 */
	max?: Record<string, "ask" | "deny">;
	/**
	 * The class form (ADR 0107; what a fresh `enroll` writes now): class -> never | ask | run.
	 * When given, it is written instead of `max`, e.g. `{ agents: "ask" }` for `--limit agents=ask`.
	 */
	limits?: Record<string, string>;
	/** The machine's own rules (applied to every session, capped by `max`). */
	rules?: Record<string, "allow" | "ask" | "deny">;
	/** The machine's safe external directories (what `enroll --safe-dir`
	 * writes; absent from the file, the machine expands its own default
	 * list). Absolute paths, written verbatim. */
	safeDirs?: string[];
}

/**
 * The LEGACY ceiling that older enrollments wrote (bash and session_spawn at "ask"). It is kept as the
 * harness default on purpose: galopin migrates it on first read (bash -> command=ask, the spawn cap ->
 * agents=run, so `task` subagents still run), and the specs depend on that migration holding.
 */
export const ENROLL_DEFAULT_MAX: Record<string, "ask" | "deny"> = {
	bash: "ask",
	session_spawn: "ask",
};

/** The machine's own policy (`policy.json`, what `enroll` flags would write). */
export interface MachinePolicy {
	permission?: MachinePermission;
	allowFreeModels?: boolean;
	/** Paired with "Force Pystino models" off (`enroll --allow-opencode-provider`). */
	allowEngineProviders?: boolean;
	workspaceRoots?: string[];
	/** The owner's own list of files to hide (`--file-deny`). */
	fileDeny?: string[];
	/** The terminal veto (ADR 0090, absent reads "denied"; `enroll` allows it). */
	terminal?: "allowed" | "denied";
	maxTerminals?: number;
	/** The relayed-coordination veto (ADR 0121, default allowed; `policy set --no-relayed-coordination`). */
	relayedCoordination?: "allowed" | "denied";
	/** A word older versions wrote (the editor's save veto); galopin ignores it. */
	fileWrite?: "allowed" | "denied";
	/** Safe external directories given relative to the machine's own isolated
	 * home directory (joined at write time), so entries under the home display
	 * as "~…" in the panel, the way a real enrollment's do. */
	safeDirsUnderHome?: string[];
}

/** Why the real Playwright MCP cannot be exercised here, or null when it can. */
export function playwrightEngineUnavailable(): string | null {
	if (process.env.CI && !process.env.E2E_PLAYWRIGHT_ENGINE) {
		return "this spec installs @playwright/mcp from npm, which the CI job is not set up for; set E2E_PLAYWRIGHT_ENGINE=1 to run it";
	}
	try {
		execFileSync("node", ["--version"], { stdio: "pipe" });
		execFileSync("npm", ["--version"], { stdio: "pipe" });
	} catch {
		return "node and npm are needed to install @playwright/mcp";
	}
	return null;
}

/** Sets galopin's browser connector up against a stand-in for the desktop app, as the app does. */
async function setUpPlaywrightEngine(stateDir: string, home: string): Promise<StandInApp> {
	const app = await startStandInApp(stateDir);
	const env = {
		...process.env,
		HOME: home,
		npm_config_cache: join(E2E_CACHE_ROOT, "npm-cache"),
	};
	for (const command of ["setup", "enable"]) {
		execFileSync(
			agentBinary(),
			["browser", command, "--connect-file", app.connectFile, "--state-dir", stateDir],
			{ env, stdio: "pipe", timeout: 300_000 }
		);
	}
	return app;
}

/** A port nothing listens on now, for galopin's own proxy. */
async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise((resolve) => server.close(resolve));
	return port;
}

export async function startMachine(input: {
	sub: string;
	name?: string;
	policy?: MachinePolicy;
	/** The app to dial; the stack's own by default (a spec that runs a second app passes its URL). */
	cerea?: string;
	/**
	 * The engine that runs the sessions; opencode by default. goose and Vibe read the models from
	 * the gateway through galopin's own proxy, so they run with it (`GALOPIN_GOOSE_BIN` and
	 * `GALOPIN_VIBE_BIN` name the binaries). "all" names none, as the service of a paired computer
	 * does: galopin finds the agents itself.
	 */
	engine?: "goose" | "vibe" | "all";
	/** Run no coding agent, only the machine's connectors (`run --connectors-only`). */
	connectorsOnly?: boolean;
	/** The machine's `mcp.json` `mcpServers`, written to its state dir before it starts. */
	mcpServers?: Record<string, unknown>;
	/** A folder shared through the built-in `cerea-files` connector (`galopin files add`). */
	sharedFolder?: string;
	/** Share it with **Allow changes** (`galopin files add --write`). */
	sharedFolderWritable?: boolean;
	/**
	 * Set the real Playwright MCP up and enable it as the desktop app does (`galopin browser setup`
	 * and `enable` with `--connect-file`): the pinned `@playwright/mcp` is installed from its lockfile
	 * (needs npm's registry) and attached to a stand-in for the app's browser (`standInApp.ts`).
	 */
	playwrightEngine?: boolean;
	/** The pairing code `enroll` keeps beside the credentials (file `pairing-code`), which `run` sends. */
	pairingCode?: string;
	/** Runs before galopin starts, with the home and workspace it will have: what the user did in a
	 * terminal before. */
	before?: (terminal: Terminal) => void | Promise<void>;
}): Promise<Machine> {
	await buildAgent();
	const name = input.name ?? `e2e-box-${randomUUID().slice(0, 6)}`;
	const root = mkdtempSync(join(e2eScratch(), "machine-"));
	const tmp = join(root, "tmp");
	mkdirSync(tmp);
	const workspace = join(root, "repo");
	mkdirSync(workspace);
	execFileSync("git", ["init", "-q"], { cwd: workspace });
	writeFileSync(join(workspace, "README.md"), "# e2e repo\n");

	const minted = (await (
		await fetch(`${MOCK_OIDC_ISSUER}/__control/mint`, {
			method: "POST",
			body: JSON.stringify({ sub: input.sub }),
		})
	).json()) as { access_token: string; refresh_token: string; expires_in: number };

	const creds = join(root, "creds.json");
	writeFileSync(
		creds,
		JSON.stringify({
			issuer: MOCK_OIDC_ISSUER,
			token_endpoint: `${MOCK_OIDC_ISSUER}/token`,
			client_id: "opencode-enrollment",
			gateway: MOCK_OPENAI_BASE_URL,
			group: "",
			refresh_token: minted.refresh_token,
			access_token: minted.access_token,
			expires_in: minted.expires_in,
			obtained_at_unix: Math.floor(Date.now() / 1000),
			...(input.engine ? { shim_port: await freePort(), shim_secret: randomUUID() } : {}),
			...(input.engine === "all" ? { opencode_config: join(root, "opencode.json") } : {}),
		}),
		{ mode: 0o600 }
	);
	if (input.pairingCode) {
		writeFileSync(join(root, "pairing-code"), `${input.pairingCode}\n`, { mode: 0o600 });
	}

	const [providerId, modelId] = MACHINE_MODEL.split("/");
	const opencodeConfig = join(root, "opencode.json");
	writeFileSync(
		opencodeConfig,
		JSON.stringify({
			$schema: "https://opencode.ai/config.json",
			provider: {
				[providerId]: {
					npm: "@ai-sdk/openai-compatible",
					name: "Pystino (mock)",
					options: { baseURL: MOCK_OPENAI_BASE_URL, apiKey: "e2e" },
					models: {
						[modelId]: {
							name: "Mock Model",
							limit: { context: 128000, output: 8192 },
							// The thinking-effort levels galopin enroll writes for a
							// reasoning-capable gateway model.
							variants: {
								low: { reasoningEffort: "low" },
								medium: { reasoningEffort: "medium" },
								high: { reasoningEffort: "high" },
							},
						},
					},
				},
				// A non-gateway provider: listed by opencode, but off the panel unless the
				// machine allows free models.
				freebie: {
					npm: "@ai-sdk/openai-compatible",
					name: "Free (mock)",
					options: { baseURL: MOCK_OPENAI_BASE_URL, apiKey: "e2e" },
					models: { "free-model": { name: "Free Model" } },
				},
			},
			model: MACHINE_MODEL,
			small_model: MACHINE_MODEL,
			permission: { edit: "ask", bash: "ask", webfetch: "ask" },
			share: "disabled",
			autoupdate: false,
		})
	);

	// opencode keeps its data under XDG dirs; isolate them so the run never sees the
	// developer's own sessions, auth or config.
	const home = join(root, "home");
	mkdirSync(home);
	const terminal: Terminal = {
		home,
		workspace,
		env: {
			...process.env,
			HOME: home,
			XDG_CONFIG_HOME: join(home, ".config"),
			XDG_DATA_HOME: join(home, ".local/share"),
			XDG_STATE_HOME: join(home, ".local/state"),
			TMPDIR: tmp,
			// Shared across runs: opencode installs its provider packages here on first start,
			// and a cold install per test would dominate the run.
			XDG_CACHE_HOME:
				process.env.PYSTINO_E2E_OPENCODE_CACHE ?? join(E2E_CACHE_ROOT, "opencode-cache"),
		},
	};
	await input.before?.(terminal);
	const stateDir = join(root, "state");
	mkdirSync(stateDir);
	// Always written: a machine enrolled by the real command has a policy.json
	// with the default ceiling, and the permission specs depend on it.
	const policy = input.policy ?? {};
	writeFileSync(
		join(stateDir, "policy.json"),
		JSON.stringify({
			permission: {
				...(policy.permission?.limits
					? { limits: policy.permission.limits }
					: { max: policy.permission?.max ?? ENROLL_DEFAULT_MAX }),
				...(policy.permission?.rules ? { rules: policy.permission.rules } : {}),
				...(policy.permission?.safeDirs || policy.safeDirsUnderHome
					? {
							safeDirs: [
								...(policy.permission?.safeDirs ?? []),
								...(policy.safeDirsUnderHome?.map((d) => join(home, d)) ?? []),
							],
						}
					: {}),
			},
			allowFreeModels: policy.allowFreeModels ?? false,
			...(policy.allowEngineProviders ? { allowEngineProviders: true } : {}),
			workspaceRoots: policy.workspaceRoots ?? [],
			...(policy.fileDeny ? { fileDeny: policy.fileDeny } : {}),
			// a fresh enroll allows background subagents, and opencode 2 has only that kind
			backgroundSubagents: "allowed",
			...(policy.terminal ? { terminal: policy.terminal } : {}),
			...(policy.maxTerminals ? { maxTerminals: policy.maxTerminals } : {}),
			...(policy.fileWrite ? { fileWrite: policy.fileWrite } : {}),
			...(policy.relayedCoordination ? { relayedCoordination: policy.relayedCoordination } : {}),
		})
	);
	if (input.sharedFolder) {
		execFileSync(
			agentBinary(),
			[
				"files",
				"add",
				input.sharedFolder,
				...(input.sharedFolderWritable ? ["--write"] : []),
				"--state-dir",
				stateDir,
			],
			{ stdio: "pipe", env: { ...process.env, HOME: join(root, "home") } }
		);
	}
	const app = input.playwrightEngine ? await setUpPlaywrightEngine(stateDir, home) : null;
	if (input.mcpServers) {
		writeFileSync(join(stateDir, "mcp.json"), JSON.stringify({ mcpServers: input.mcpServers }));
	}
	let output = "";
	const launch = (): ChildProcess => {
		const child: ChildProcess = spawn(
			agentBinary(),
			[
				"run",
				...(input.connectorsOnly ? ["--connectors-only"] : []),
				"--state-dir",
				stateDir,
				"--creds",
				creds,
				"--cerea",
				input.cerea ?? E2E_APP_URL,
				...(input.engine === "all"
					? []
					: input.engine
						? ["--backend", input.engine]
						: ["--no-shim", "--opencode-config", opencodeConfig]),
				"--machine-name",
				name,
			],
			{
				// Detached: galopin leads its own process group, so stopping it
				// takes its opencode child with it (stopTree kills the group).
				detached: true,
				env: terminal.env,
				stdio: ["ignore", "pipe", "pipe"],
			}
		);
		child.stdout?.on("data", (chunk) => (output += chunk));
		child.stderr?.on("data", (chunk) => (output += chunk));
		return child;
	};
	let child = launch();

	return {
		/** Stop galopin and start it again on the same state, as the desktop app does on a restart. */
		restart: async () => {
			await stopTree(child);
			output += "\n--- restarted ---\n";
			child = launch();
		},
		name,
		root,
		workspace,
		refreshToken: minted.refresh_token,
		terminal,
		logs: () => output,
		stop: async () => {
			await stopTree(child);
			await app?.stop();
			rmSync(root, { recursive: true, force: true });
		},
	};
}
