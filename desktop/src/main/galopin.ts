/**
 * The galopin sidecar: finding it, running one-shot commands, supervising `galopin run`.
 * Everything runs the binary the app ships (or `GALOPIN_BIN`), with arguments built in
 * `galopinArgs.ts`; output is streamed line by line to the UI.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { engineInstallArgs, galopinConfigDir, terminalCommand, withCreds } from "./galopinArgs.ts";
import { isOwnEngine, TOOL_LABELS } from "./galopinInfo.ts";
import { lockHolderPid } from "./galopinScan.ts";
import type { OwnEngine } from "../shared/ipc.ts";
import { pairingFor, readCreds, type Pairing, type ServerIdentity } from "./pairing.ts";

export function findGalopin(opts: {
	resources?: string;
	devRoot: string;
	env?: NodeJS.ProcessEnv;
	/** A packaged app runs only the galopin it ships: no environment variable can swap in another. */
	packaged?: boolean;
}): string | undefined {
	const env = opts.env ?? process.env;
	const candidates = [
		opts.packaged ? undefined : env.GALOPIN_BIN,
		opts.resources && join(opts.resources, "galopin", "galopin"),
		join(opts.devRoot, "resources", "galopin", "galopin"),
	].filter((p): p is string => !!p);
	return candidates.find((p) => existsSync(p));
}

/** Set to "1" on every galopin the app runs, so galopin reports its upgrade as the app's
 * (`hello.agent.upgrade.reason` "desktop_app", agent/PROTOCOL.md) and Cerea never offers the
 * install command, which would put a second galopin beside the app's. */
export const DESKTOP_APP_ENV = "CEREA_DESKTOP_APP";

/** The environment of the app's galopin: the app's own, its shim directory, and the desktop mark. */
export function galopinEnv(base: NodeJS.ProcessEnv, shimDir: string): NodeJS.ProcessEnv {
	return { ...base, GALOPIN_INSTALL_DIR: shimDir, [DESKTOP_APP_ENV]: "1" };
}

export interface RunResult {
	code: number | null;
	output: string;
}

/** `stopped`: the user ended it (Stop, a profile switch or removal, quit), so nothing is to be said. */
export type EngineResult = { ok: true } | { ok: false; reason: string; stopped?: true };

const STOPPED: EngineResult = { ok: false, reason: "The installation was stopped.", stopped: true };

/** galopin's own reason: its last `error:` line, else the last thing it said. */
function failureReason(r: RunResult): string {
	const lines = r.output
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	const error = lines.findLast((l) => l.startsWith("error: "));
	return error?.slice("error: ".length) ?? lines.at(-1) ?? `exit ${r.code}`;
}

export class Galopin {
	private run?: ChildProcess;
	private wantRunning = false;
	private strikes = 0;
	private startedAt = 0;
	/** The PID of the other galopin that holds this pairing, when galopin refused to start for it. */
	private holder: number | undefined;
	/** The restart waiting out its backoff after `galopin run` stopped. */
	private retry: NodeJS.Timeout | undefined;
	/** Engine installs under way; `stop` and `interrupt` end them. */
	private readonly installs = new Map<AbortController, OwnEngine>();
	/** Calls of `interrupt` not yet released: no engine is installed meanwhile. */
	private holds = 0;
	/** The install `start` is waiting for before it runs galopin. */
	private starting: AbortController | undefined;

	constructor(
		readonly bin: string | undefined,
		private readonly onLine: (line: string) => void,
		private env: NodeJS.ProcessEnv = process.env,
		private readonly onChange: () => void = () => {},
		/** This profile's credentials file; absent for the profile that uses galopin's default directory. */
		readonly credsPath?: string,
		/** The profile's server: a pairing counts only if it is for this one. */
		private readonly server?: ServerIdentity
	) {}

	get available(): boolean {
		return !!this.bin;
	}

	/** Run every later galopin command with this directory first on PATH (the app's own Node). */
	useNode(binDir: string): void {
		if ((this.env.PATH ?? "").split(delimiter)[0] === binDir) return;
		// GALOPIN_NODE_DIR lets galopin itself find the app's node for a connector it starts.
		this.env = {
			...this.env,
			PATH: `${binDir}${delimiter}${this.env.PATH ?? ""}`,
			GALOPIN_NODE_DIR: binDir,
		};
	}

	configDir(): string {
		if (this.credsPath) return dirname(this.credsPath);
		return galopinConfigDir(this.env);
	}
	credentialsFile(): string {
		return join(this.configDir(), "credentials.json");
	}
	/** Whether this profile's directory holds a pairing for THIS profile's server. */
	pairing(): Pairing {
		const creds = existsSync(this.credentialsFile())
			? readCreds(this.credentialsFile())
			: undefined;
		if (!creds && existsSync(this.credentialsFile()))
			return { state: "other", address: "another server" };
		return this.server
			? pairingFor(creds, this.server)
			: creds
				? { state: "ok" }
				: { state: "none" };
	}
	paired(): boolean {
		return this.pairing().state === "ok";
	}
	/** The address this computer is paired with, as galopin recorded it (empty when unknown). */
	pairedAddress(): string {
		return readCreds(this.credentialsFile())?.cerea ?? "";
	}
	/** Forget the pairing on this computer: the credentials are kept aside, not deleted. */
	unpairLocal(): string | undefined {
		// Only a pairing that is this profile's is set aside: another server's is not ours to touch.
		if (!this.paired()) return undefined;
		const to = `${this.credentialsFile()}.unpaired-${Date.now()}`;
		renameSync(this.credentialsFile(), to);
		return to;
	}

	/** The goose or Vibe this profile's pairing runs; undefined for opencode, connectors only or no pairing. */
	pairedEngine(): OwnEngine | undefined {
		if (!this.paired()) return undefined;
		const creds = readCreds(this.credentialsFile());
		return creds?.mode !== "connectors" && creds?.engine && isOwnEngine(creds.engine)
			? creds.engine
			: undefined;
	}

	/** The engine being installed or checked, "" when none is. */
	get preparing(): OwnEngine | "" {
		for (const [abort, engine] of this.installs) if (!abort.signal.aborted) return engine;
		return "";
	}

	/** Running, installing, or about to run: not to be replaced by another instance without `stop`. */
	get busy(): boolean {
		return this.startingOrRunning || this.retry !== undefined;
	}

	/** What keeps `start` from doing anything (a pending restart is replaced, not kept). */
	private get startingOrRunning(): boolean {
		return this.running || this.starting !== undefined || this.preparing !== "";
	}

	/**
	 * Ends the installs under way and refuses new ones until the returned function is called. For
	 * what has to wait its turn in the queue behind an install (Stop, a profile switch or removal)
	 * or cannot wait for one (quit).
	 */
	interrupt(): () => void {
		this.holds++;
		this.abortInstalls();
		let held = true;
		return () => {
			if (held) this.holds--;
			held = false;
		};
	}

	private abortInstalls(): void {
		this.starting = undefined;
		for (const abort of this.installs.keys()) abort.abort();
	}

	/** `galopin engine install`: quick when the pinned release is already there. */
	async installEngine(
		engine: OwnEngine,
		abort: AbortController = new AbortController()
	): Promise<EngineResult> {
		if (this.holds > 0) return STOPPED;
		this.installs.set(abort, engine);
		this.onChange();
		try {
			const r = await this.exec(engineInstallArgs(engine), { signal: abort.signal });
			if (abort.signal.aborted) return STOPPED;
			return r.code === 0 ? { ok: true } : { ok: false, reason: failureReason(r) };
		} finally {
			this.installs.delete(abort);
			this.onChange();
		}
	}

	/**
	 * Enrols with `args`, after installing the engine it names. When that fails nothing is enrolled
	 * and `beforeEnroll` (stopping the galopin of the existing pairing) is not run.
	 */
	async enroll(
		args: string[],
		engine: string | undefined,
		beforeEnroll?: () => Promise<void>
	): Promise<{ code: number | null; output: string; engineError?: string; stopped?: true }> {
		if (engine && isOwnEngine(engine)) {
			const r = await this.installEngine(engine);
			if (!r.ok && r.stopped) return { code: null, output: "", stopped: true };
			if (!r.ok)
				return {
					code: null,
					output: "",
					engineError: `${TOOL_LABELS[engine]} could not be installed: ${r.reason}`,
				};
		}
		await beforeEnroll?.();
		return this.exec(args);
	}

	/** Run a command to the end, streaming its lines. */
	exec(
		rawArgs: string[],
		opts: {
			quiet?: boolean;
			/** Added to galopin's environment for this command only. */
			env?: NodeJS.ProcessEnv;
			/** Every chunk galopin prints, as it comes (the sign-in address of a pairing). */
			onText?: (text: string) => void;
			/** Ends the command (galopin is stopped, the result is its exit as killed). */
			signal?: AbortSignal;
		} = {}
	): Promise<RunResult> {
		const args = withCreds(rawArgs, this.credsPath);
		return new Promise((resolve) => {
			if (!this.bin)
				return resolve({ code: null, output: "galopin is not installed with this app." });
			if (!opts.quiet) this.onLine(`$ galopin ${args.join(" ")}`);
			const child = spawn(this.bin, args, {
				env: opts.env ? { ...this.env, ...opts.env } : this.env,
				stdio: ["ignore", "pipe", "pipe"],
				...(opts.signal ? { signal: opts.signal } : {}),
			});
			let output = "";
			const feed = (b: Buffer) => {
				const text = b.toString();
				output += text;
				opts.onText?.(text);
				if (!opts.quiet) for (const l of text.split(/\r?\n/)) if (l) this.onLine(l);
			};
			child.stdout.on("data", feed);
			child.stderr.on("data", feed);
			child.on("error", (e) => resolve({ code: null, output: String(e) }));
			child.on("close", (code) => resolve({ code, output }));
		});
	}

	get running(): boolean {
		return !!this.run && this.run.exitCode === null;
	}

	/** The PID of the app's own `galopin run`, while it runs (other copies are told apart by it). */
	get pid(): number | undefined {
		return this.running ? this.run?.pid : undefined;
	}

	/** The PID named by galopin's lock refusal, when another copy holds this pairing (else undefined). */
	get lockHolder(): number | undefined {
		return this.holder;
	}

	/**
	 * Keep `galopin run` going: restarted when it stops, unless it fails at once three times. A goose or
	 * Vibe pairing has its engine installed first (an app update can pin a newer one), in the background.
	 */
	start(): void {
		if (!this.bin || this.holds > 0 || this.startingOrRunning) return;
		// Never run galopin for a profile with another server's pairing.
		const p = this.pairing();
		if (p.state === "other") {
			this.onLine(
				`Not starting galopin: this computer is paired with ${p.address}, not this profile's server.`
			);
			return;
		}
		this.cancelRetry();
		this.wantRunning = true;
		this.strikes = 0;
		const engine = this.pairedEngine();
		if (engine) void this.startWithEngine(engine);
		else this.spawnRun();
	}

	private async startWithEngine(engine: OwnEngine): Promise<void> {
		const abort = new AbortController();
		this.starting = abort;
		const r = await this.installEngine(engine, abort);
		// stopped meanwhile, or stopped and started again: that start runs galopin, not this one
		if (this.starting !== abort) return;
		this.starting = undefined;
		if (!r.ok && r.stopped) return;
		// A failure (offline, say) starts galopin all the same: an older copy still works.
		if (!r.ok) this.onLine(`${TOOL_LABELS[engine]} could not be installed: ${r.reason}`);
		if (this.pairing().state !== "other") this.spawnRun();
		this.onChange();
	}

	private spawnRun(): void {
		if (!this.bin || !this.wantRunning || this.running) return;
		this.startedAt = Date.now();
		this.holder = undefined;
		this.onLine("$ galopin run");
		const child = spawn(this.bin, withCreds(["run"], this.credsPath), {
			env: this.env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		this.run = child;
		this.onChange();
		const feed = (b: Buffer) => {
			for (const l of b.toString().split(/\r?\n/)) {
				if (!l) continue;
				this.onLine(l);
				const pid = lockHolderPid(l);
				if (pid !== undefined) {
					this.holder = pid;
					this.onChange();
				}
			}
		};
		child.stdout.on("data", feed);
		child.stderr.on("data", feed);
		child.on("close", (code) => {
			if (this.run === child) this.run = undefined;
			this.onChange();
			if (!this.wantRunning) return;
			this.strikes = Date.now() - this.startedAt < 5000 ? this.strikes + 1 : 0;
			if (this.strikes >= 3) {
				this.wantRunning = false;
				this.onLine(
					`galopin run stopped at once ${this.strikes} times (exit ${code}); not restarting.`
				);
				return;
			}
			this.cancelRetry();
			this.retry = setTimeout(
				() => {
					this.retry = undefined;
					this.spawnRun();
				},
				2000 * (this.strikes + 1)
			);
			this.retry.unref();
		});
	}

	private cancelRetry(): void {
		clearTimeout(this.retry);
		this.retry = undefined;
	}

	/** Stops `galopin run` and resolves when the process has exited (killed after 5 s). */
	stop(): Promise<void> {
		this.wantRunning = false;
		this.cancelRetry();
		this.abortInstalls();
		const child = this.run;
		if (!child || child.exitCode !== null) return Promise.resolve();
		return new Promise((resolve) => {
			const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
			child.once("close", () => {
				clearTimeout(kill);
				resolve();
			});
			child.kill("SIGTERM");
		});
	}

	/** Whether a galopin service (systemd user unit, LaunchAgent) is installed for this user. */
	serviceInstalled(home = process.env.HOME ?? "", xdg = process.env.XDG_CONFIG_HOME): boolean {
		return (
			existsSync(join(xdg || join(home, ".config"), "systemd", "user", "galopin.service")) ||
			existsSync(join(home, "Library", "LaunchAgents", "org.cerea.galopin.plist"))
		);
	}

	/** A tool in a terminal window: interactive, so it needs a real terminal and not a pipe. */
	launchInTerminal(argv: string[], cwd: string): { ok: boolean; message: string } {
		if (!this.bin) return { ok: false, message: "galopin is not installed with this app." };
		const path = (this.env.PATH ?? "").split(delimiter);
		const exists = (b: string) => path.some((d) => existsSync(join(d, b)));
		const t = terminalCommand(process.platform, [this.bin, ...argv], cwd, exists);
		if (!t)
			return {
				ok: false,
				message: `No terminal program found. Run in a terminal: galopin ${argv.join(" ")}`,
			};
		const child = spawn(t.command, t.args, { env: this.env, stdio: "ignore", detached: true });
		child.on("error", () => {});
		child.unref();
		return { ok: true, message: `Opened ${argv.join(" ")} in a terminal.` };
	}
}
