import type { Audit } from "./audit.ts";
import type { DockerApi } from "./docker.ts";
import { P_RUNTIME, type ManagerConfig } from "./config.ts";
import { HttpError } from "../shared/http.ts";
import {
	KIND_MACHINE,
	LABEL_INSTANCE,
	LABEL_KIND,
	LABEL_LEASE,
	LABEL_MANAGED,
	LABEL_OWNER,
	LABEL_VOLUME,
	MACHINE_HOME,
	NAME_PREFIX,
	VOLUME_PREFIX,
	isManaged,
} from "../shared/labels.ts";
import { machineContainerSpec, type Enrolment } from "./spec.ts";

/** Where galopin keeps its state in a hosted machine, and the two files the manager looks for. */
export const GALOPIN_STATE = `${MACHINE_HOME}/.config/galopin`;
export const CREDENTIALS_FILE = `${GALOPIN_STATE}/credentials.json`;
export const ACTIVITY_FILE = `${GALOPIN_STATE}/activity`;

const OWNER_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
/** An environment id is the one Cerea names (a 24-hex ObjectId): the manager never makes one up. */
const ENVIRONMENT_RE = /^[0-9a-f]{24}$/;
const CODE_RE = /^cenrol_[A-Za-z0-9_-]{32,128}$/;
const URL_RE = /^https?:\/\/[A-Za-z0-9.:\-[\]]{1,200}(\/[A-Za-z0-9._~\-/]{0,100})?$/;

export type MachineState = "running" | "stopped";

/**
 * How long a freshly made machine counts as still being created: the life of its one-time
 * enrolment code (Cerea's ENROLMENT_TTL_MS). Past it, a machine that never enrolled can be
 * stopped or deleted again, so a failed creation is never trapped.
 */
export const CREATING_WINDOW_MS = 10 * 60_000;

export interface MachineEnv {
	id: string;
	owner: string;
	volume: string;
	containerId: string | null;
	state: MachineState;
	createdAt: number;
	startedAt: number | null;
	/** The running container still carries an enrolment code in its environment. */
	enrolmentInEnv: boolean;
	/** True while `settle` swaps the container: the machine is reported as it was, not as stopped. */
	settling?: boolean;
	busy: boolean;
	/**
	 * Stopped, but not by a stop of the user or the idle timer: the container ended by itself, or
	 * `settle` could not replace it. Cleared by a completed stop and by a start that works; a start
	 * that fails leaves it. After a manager restart it is known only while the container is there.
	 */
	exited: boolean;
	/** The home's size (MB) when it was last read: at a stop, or by the reaper. A start is refused above the disk limit. */
	lastUsageMb: number | null;
}

export function volumeName(id: string): string {
	return `${VOLUME_PREFIX}${id}`;
}
/** The Docker network option that takes the host's address off the machines bridge. */
export const ISOLATED_OPTION = "com.docker.network.bridge.gateway_mode_ipv4";
/** How long a look at the machines network is trusted. */
export const NETWORK_CHECK_TTL_MS = 30_000;

export function machineContainerName(id: string): string {
	return `${NAME_PREFIX}m-${id}`;
}

/** The table key: an environment is only ever reached through its owner AND its id. */
const keyOf = (owner: string, id: string) => `${owner}/${id}`;

/**
 * Class P: hosted machines, each its own environment keyed by owner and environment id (an owner
 * may hold several, up to `machines.perUser`), each with its home on a named volume of its own,
 * always under gVisor. The table is rebuilt from Docker (volumes and containers carry the
 * manager's labels), so a manager restart adopts running and stopped environments instead of
 * losing or removing them.
 */
export class MachineManager {
	private envs = new Map<string, MachineEnv>(); // by owner/environment id
	private config: ManagerConfig;
	private docker: DockerApi;
	private audit: Audit;
	private now: () => number;
	private adopted = false;
	private networkCheck: {
		at: number;
		state: Awaited<ReturnType<MachineManager["networkState"]>>;
	} | null = null;

	constructor(deps: {
		config: ManagerConfig;
		docker: DockerApi;
		audit: Audit;
		now?: () => number;
	}) {
		this.config = deps.config;
		this.docker = deps.docker;
		this.audit = deps.audit;
		this.now = deps.now ?? Date.now;
	}

	/** Whether the daemon can run class P at all: `runsc` registered. Never `runc`, whatever is configured. */
	async runscRegistered(): Promise<boolean> {
		try {
			return (await this.docker.runtimes()).includes(P_RUNTIME);
		} catch {
			return false;
		}
	}

	private async requireRunsc(owner: string, action: string, actor: string): Promise<void> {
		if (await this.runscRegistered()) return;
		this.audit.write({
			action,
			outcome: "denied",
			kind: KIND_MACHINE,
			owner,
			actor,
			detail: { reason: "runsc_unavailable" },
		});
		throw new HttpError(
			503,
			"runsc_unavailable",
			"hosted machines need the gVisor runtime (runsc) registered with Docker: they never run without it"
		);
	}

	/**
	 * Whether the machines network is isolated (no host address on its bridge): the check is the network's
	 * own option, read from Docker and remembered for NETWORK_CHECK_TTL_MS. A failed look counts as "not
	 * known", which refuses as well: the guard is only worth anything if it fails closed.
	 */
	async networkState(): Promise<{
		ok: boolean;
		reason: "isolated" | "missing" | "not_isolated" | "unreadable";
	}> {
		const now = this.now();
		if (this.networkCheck && now - this.networkCheck.at < NETWORK_CHECK_TTL_MS) {
			return this.networkCheck.state;
		}
		let state: { ok: boolean; reason: "isolated" | "missing" | "not_isolated" | "unreadable" };
		try {
			const net = await this.docker.inspectNetwork(this.config.machines.network);
			if (!net) state = { ok: false, reason: "missing" };
			else if (net.Options?.[ISOLATED_OPTION] === "isolated")
				state = { ok: true, reason: "isolated" };
			else state = { ok: false, reason: "not_isolated" };
		} catch {
			state = { ok: false, reason: "unreadable" };
		}
		this.networkCheck = { at: now, state };
		return state;
	}

	private async requireIsolatedNetwork(
		owner: string,
		action: string,
		actor: string
	): Promise<void> {
		const state = await this.networkState();
		if (state.ok) return;
		this.audit.write({
			action,
			outcome: "denied",
			kind: KIND_MACHINE,
			owner,
			actor,
			detail: { reason: "network_not_isolated", network: state.reason },
		});
		throw new HttpError(
			503,
			"network_not_isolated",
			`the machines network ${this.config.machines.network} is not isolated (${ISOLATED_OPTION}=isolated, Docker 28 or newer), so no cloud environment starts on it: recreate it as described in docs/cloud-environments.md ("Network isolation"), then try again`
		);
	}

	private requireEnabled(owner: string, action: string, actor: string): void {
		if (this.config.machinesEnabled) return;
		this.audit.write({
			action,
			outcome: "denied",
			kind: KIND_MACHINE,
			owner,
			actor,
			detail: { reason: "machines_disabled" },
		});
		throw new HttpError(
			403,
			"machines_disabled",
			"hosted machines are not enabled (SANDBOX_MACHINES_ENABLED)"
		);
	}

	/** Rebuilds the table from the labelled volumes and containers of this instance. */
	async adopt(): Promise<number> {
		const filter = [
			`${LABEL_MANAGED}=1`,
			`${LABEL_INSTANCE}=${this.config.instance}`,
			`${LABEL_KIND}=${KIND_MACHINE}`,
		];
		const volumes = await this.docker.listVolumes(filter);
		const containers = await this.docker.listManaged(filter);
		const next = new Map<string, MachineEnv>();
		for (const v of volumes) {
			const labels = v.Labels ?? {};
			if (!isManaged(labels, this.config.instance) || labels[LABEL_KIND] !== KIND_MACHINE) continue;
			const owner = labels[LABEL_OWNER];
			const id = labels[LABEL_LEASE];
			if (!owner || !id || v.Name !== volumeName(id) || next.has(keyOf(owner, id))) continue;
			next.set(keyOf(owner, id), {
				id,
				owner,
				volume: v.Name,
				containerId: null,
				state: "stopped",
				createdAt: Number(labels["cerea.sandbox.created"] ?? this.now()),
				startedAt: null,
				enrolmentInEnv: false,
				busy: false,
				exited: false,
				lastUsageMb: null,
			});
		}
		for (const c of containers) {
			const labels = c.Config?.Labels ?? {};
			const env = next.get(keyOf(labels[LABEL_OWNER] ?? "", labels[LABEL_LEASE] ?? ""));
			if (!env) continue;
			const info = await this.docker.inspect(c.Id);
			if (!info) continue;
			env.containerId = c.Id;
			env.state = info.State?.Running ? "running" : "stopped";
			env.startedAt = env.state === "running" ? this.now() : null;
			// A stop removes the container: one that is still there and not running ended by itself.
			env.exited = env.state === "stopped";
			env.enrolmentInEnv = (info.Config?.Env ?? []).some((e) =>
				e.startsWith("GALOPIN_ENROL_CODE=")
			);
		}
		this.envs = next;
		this.adopted = true;
		return next.size;
	}

	get ready(): boolean {
		return this.adopted;
	}

	/** The owner's environment with this id; another owner's id is the same 404 as an unknown one. */
	private get(owner: string, id: string): MachineEnv {
		this.checkOwner(owner);
		this.checkEnvironment(id);
		const env = this.envs.get(keyOf(owner, id));
		if (!env) throw new HttpError(404, "no_such_machine", "this owner has no such hosted machine");
		return env;
	}

	private checkEnvironment(id: unknown): asserts id is string {
		if (typeof id !== "string" || !ENVIRONMENT_RE.test(id)) {
			throw new HttpError(400, "bad_environment", "the environment id is 24 hex characters");
		}
	}

	private ownedBy(owner: string): MachineEnv[] {
		return [...this.envs.values()].filter((e) => e.owner === owner);
	}

	private checkOwner(owner: unknown): asserts owner is string {
		if (typeof owner !== "string" || !OWNER_RE.test(owner)) {
			throw new HttpError(
				400,
				"bad_owner",
				"owner is 1-128 characters of letters, digits and _ . : @ -"
			);
		}
	}

	private checkEnrolment(e: unknown): Enrolment | undefined {
		if (e === undefined || e === null) return undefined;
		const r = e as Record<string, unknown>;
		if (
			typeof r.code !== "string" ||
			!CODE_RE.test(r.code) ||
			typeof r.url !== "string" ||
			!URL_RE.test(r.url)
		) {
			throw new HttpError(
				400,
				"bad_enrolment",
				"enrolment needs a cenrol_ code and an http(s) url"
			);
		}
		return { code: r.code, url: r.url };
	}

	async create(
		req: { owner: string; environment: string; enrolment?: unknown },
		actor = "service"
	): Promise<MachineEnv> {
		this.checkOwner(req.owner);
		this.checkEnvironment(req.environment);
		this.requireEnabled(req.owner, "machine.create", actor);
		const enrolment = this.checkEnrolment(req.enrolment);
		await this.requireRunsc(req.owner, "machine.create", actor);
		await this.requireIsolatedNetwork(req.owner, "machine.create", actor);
		if (!this.adopted) {
			throw new HttpError(
				503,
				"starting",
				"the manager has not yet read its hosted machines: try again shortly"
			);
		}
		if (this.envs.has(keyOf(req.owner, req.environment))) {
			throw new HttpError(409, "machine_exists", "this hosted machine already exists");
		}
		// The per-user limit is enforced here as well as in Cerea: a caller that skips Cerea's count
		// still cannot take more than the operator allows one owner.
		if (this.ownedBy(req.owner).length >= this.config.machines.perUser) {
			this.audit.write({
				action: "machine.create",
				outcome: "denied",
				kind: KIND_MACHINE,
				owner: req.owner,
				actor,
				detail: { reason: "quota_user", per_user: this.config.machines.perUser },
			});
			throw new HttpError(
				429,
				"quota_user",
				`this owner already has the most hosted machines allowed (${this.config.machines.perUser})`
			);
		}
		if (this.envs.size >= this.config.machines.maxEnvironments) {
			this.audit.write({
				action: "machine.create",
				outcome: "denied",
				kind: KIND_MACHINE,
				owner: req.owner,
				actor,
				detail: { reason: "quota_global" },
			});
			throw new HttpError(429, "quota_exceeded", "the limit on hosted machines is reached");
		}
		const id = req.environment;
		const env: MachineEnv = {
			id,
			owner: req.owner,
			volume: volumeName(id),
			containerId: null,
			state: "stopped",
			createdAt: this.now(),
			startedAt: null,
			enrolmentInEnv: false,
			busy: true,
			exited: false,
			lastUsageMb: null,
		};
		this.envs.set(keyOf(req.owner, id), env);
		try {
			await this.docker.createVolume(env.volume, {
				[LABEL_MANAGED]: "1",
				[LABEL_INSTANCE]: this.config.instance,
				[LABEL_KIND]: KIND_MACHINE,
				[LABEL_OWNER]: env.owner,
				[LABEL_LEASE]: env.id,
				"cerea.sandbox.created": String(env.createdAt),
			});
			await this.launch(env, enrolment);
		} catch (err) {
			await this.discard(env);
			this.audit.write({
				action: "machine.create",
				outcome: "failure",
				lease: id,
				kind: KIND_MACHINE,
				owner: req.owner,
				actor,
				detail: { error: String(err).slice(0, 200) },
			});
			throw new HttpError(503, "sandbox_start_failed", "could not start the hosted machine");
		} finally {
			env.busy = false;
		}
		this.audit.write({
			action: "machine.create",
			outcome: "success",
			lease: id,
			kind: KIND_MACHINE,
			owner: req.owner,
			actor,
			detail: this.limitsDetail(),
		});
		return env;
	}

	private limitsDetail() {
		const m = this.config.machines;
		return {
			runtime: P_RUNTIME,
			memory_mb: m.memoryMb,
			cpus: m.cpus,
			pids: m.pids,
			disk_mb: m.diskMb,
			idle_minutes: m.idleMinutes,
		};
	}

	/** Creates the container from the spec and starts it. The previous container, if any, is already gone. */
	private async launch(env: MachineEnv, enrolment?: Enrolment): Promise<void> {
		await this.requireIsolatedNetwork(env.owner, "machine.launch", "service");
		await this.docker.ensureImage(this.config.machines.image);
		env.containerId = await this.docker.createContainer(
			machineContainerName(env.id),
			machineContainerSpec(this.config, env, enrolment)
		);
		await this.docker.start(env.containerId);
		env.state = "running";
		env.exited = false;
		env.startedAt = this.now();
		env.enrolmentInEnv = enrolment !== undefined;
	}

	/**
	 * Removes a half-made environment: the container if one started, then the volume. What cannot be
	 * removed stays in the table, so that it is listed and can be deleted.
	 */
	private async discard(env: MachineEnv): Promise<void> {
		try {
			// A container of that name which is not this machine's: its volume is not ours to remove.
			if (await this.findContainer(env)) {
				if (env.containerId) await this.docker.remove(env.containerId);
				await this.docker.removeVolume(env.volume);
			}
		} catch {
			return;
		}
		this.envs.delete(keyOf(env.owner, env.id));
	}

	/**
	 * A create that timed out can still have made the container, whose id was never heard: its name
	 * tells. False when the name is held by a container that is not this machine's.
	 */
	private async findContainer(env: MachineEnv): Promise<boolean> {
		if (env.containerId) return true;
		const name = machineContainerName(env.id);
		const info = await this.docker.inspect(name);
		if (!info) return true;
		const labels = info.Config?.Labels ?? {};
		const ours =
			isManaged(labels, this.config.instance) &&
			labels[LABEL_KIND] === KIND_MACHINE &&
			labels[LABEL_OWNER] === env.owner &&
			labels[LABEL_LEASE] === env.id;
		if (ours) env.containerId = name;
		return ours;
	}

	private async removeContainer(env: MachineEnv): Promise<void> {
		if (!env.containerId) return;
		const used = await this.volumeUsageMb(env);
		if (used !== null) env.lastUsageMb = used;
		const info = await this.docker.inspect(env.containerId);
		if (info && isManaged(info.Config?.Labels, this.config.instance)) {
			if (info.State?.Running) await this.docker.stop(env.containerId);
			await this.docker.remove(env.containerId);
		}
		env.containerId = null;
		env.state = "stopped";
		env.startedAt = null;
		env.enrolmentInEnv = false;
	}

	/**
	 * True while the machine is being created: its container still carries the enrolment code (galopin
	 * has not enrolled, or `settle` has not swapped the container yet) and the code is still valid.
	 * A container that exited by itself is stopped by `sync` first, so it is never "creating".
	 */
	private async creating(env: MachineEnv): Promise<boolean> {
		await this.sync(env);
		return this.isCreating(env);
	}

	private isCreating(env: MachineEnv): boolean {
		return (
			env.state === "running" &&
			env.enrolmentInEnv &&
			env.startedAt !== null &&
			this.now() - env.startedAt < CREATING_WINDOW_MS
		);
	}

	private async refuseWhileCreating(env: MachineEnv): Promise<void> {
		if (await this.creating(env)) {
			throw new HttpError(
				409,
				"environment_busy",
				"the hosted machine is still being created: available once it is ready"
			);
		}
	}

	async stop(
		owner: string,
		id: string,
		reason = "stopped",
		actor = "service"
	): Promise<MachineEnv> {
		const env = this.get(owner, id);
		await this.refuseWhileCreating(env);
		// checked after the await above, with nothing awaited before `busy` is set: a settle that
		// began meanwhile is seen here, never overlapped
		if (env.busy) throw new HttpError(409, "busy", "the hosted machine is changing state");
		env.busy = true;
		try {
			await this.removeContainer(env);
			env.exited = false;
		} catch (err) {
			this.audit.write({
				action: "machine.stop",
				outcome: "failure",
				lease: env.id,
				kind: KIND_MACHINE,
				owner,
				actor,
				detail: { error: String(err).slice(0, 200) },
			});
			throw new HttpError(502, "docker_error", "the container runtime failed the stop");
		} finally {
			env.busy = false;
		}
		this.audit.write({
			action: "machine.stop",
			outcome: "success",
			lease: env.id,
			kind: KIND_MACHINE,
			owner,
			actor,
			detail: { reason },
		});
		return env;
	}

	/** Starts a stopped machine (a fresh container on the same volume). Running: nothing changes. */
	async start(
		owner: string,
		id: string,
		req: { enrolment?: unknown } = {},
		actor = "service"
	): Promise<MachineEnv> {
		const env = this.get(owner, id);
		this.requireEnabled(owner, "machine.start", actor);
		const enrolment = this.checkEnrolment(req.enrolment);
		await this.sync(env);
		if (env.state === "running") return env;
		if (env.busy) throw new HttpError(409, "busy", "the hosted machine is changing state");
		await this.requireRunsc(owner, "machine.start", actor);
		await this.requireIsolatedNetwork(owner, "machine.start", actor);
		env.busy = true;
		try {
			// An exited container still holds its name: it goes before a new one is made.
			await this.findContainer(env);
			if (env.containerId) await this.removeContainer(env);
			const used = env.lastUsageMb;
			if (used !== null && used > this.config.machines.diskMb) {
				this.audit.write({
					action: "machine.start",
					outcome: "denied",
					lease: env.id,
					kind: KIND_MACHINE,
					owner,
					actor,
					detail: { reason: "disk_full", used_mb: used, disk_mb: this.config.machines.diskMb },
				});
				throw new HttpError(
					409,
					"disk_full",
					"the environment's disk is over its limit: free space, then start it"
				);
			}
			await this.launch(env, enrolment);
		} catch (err) {
			if (err instanceof HttpError) throw err;
			this.audit.write({
				action: "machine.start",
				outcome: "failure",
				lease: env.id,
				kind: KIND_MACHINE,
				owner,
				actor,
				detail: { error: String(err).slice(0, 200) },
			});
			throw new HttpError(503, "sandbox_start_failed", "could not start the hosted machine");
		} finally {
			env.busy = false;
		}
		this.audit.write({
			action: "machine.start",
			outcome: "success",
			lease: env.id,
			kind: KIND_MACHINE,
			owner,
			actor,
			detail: this.limitsDetail(),
		});
		return env;
	}

	/** Removes the container and the volume: nothing of the environment is left. */
	async delete(owner: string, id: string, actor = "service"): Promise<void> {
		const env = this.get(owner, id);
		await this.refuseWhileCreating(env);
		// checked after the await above, with nothing awaited before `busy` is set: a settle that
		// began meanwhile is seen here, never overlapped
		if (env.busy) throw new HttpError(409, "busy", "the hosted machine is changing state");
		env.busy = true;
		try {
			await this.findContainer(env);
			await this.removeContainer(env);
			await this.docker.removeVolume(env.volume);
		} catch (err) {
			env.busy = false;
			this.audit.write({
				action: "machine.delete",
				outcome: "failure",
				lease: env.id,
				kind: KIND_MACHINE,
				owner,
				actor,
				detail: { error: String(err).slice(0, 200) },
			});
			throw new HttpError(502, "docker_error", "the container runtime failed the delete");
		}
		this.envs.delete(keyOf(owner, id));
		this.audit.write({
			action: "machine.delete",
			outcome: "success",
			lease: env.id,
			kind: KIND_MACHINE,
			owner,
			actor,
			detail: {},
		});
	}

	/**
	 * A container that exited by itself (galopin could not enrol, the OOM killer, a crash) is no
	 * longer running whatever the table says: look, so a status never claims a machine that is gone.
	 */
	private async sync(env: MachineEnv): Promise<void> {
		if (env.state !== "running" || !env.containerId || env.busy) return;
		let info: Awaited<ReturnType<DockerApi["inspect"]>>;
		try {
			info = await this.docker.inspect(env.containerId);
		} catch {
			return; // cannot tell: the table stands
		}
		if (info?.State?.Running) return;
		env.state = "stopped";
		env.exited = true;
		env.startedAt = null;
		this.audit.write({
			action: "machine.exited",
			outcome: "success",
			lease: env.id,
			kind: KIND_MACHINE,
			owner: env.owner,
			actor: "reaper",
			detail: { oom: info?.State?.OOMKilled === true, gone: info === null },
		});
	}

	/** `du` of the home in MB, or null when the machine is not running (a stopped volume cannot be read). */
	private async volumeUsageMb(env: MachineEnv): Promise<number | null> {
		if (!env.containerId || env.state !== "running") return null;
		try {
			const r = await this.docker.exec(env.containerId, {
				cmd: ["du", "-sk", MACHINE_HOME],
				user: this.config.machines.user,
				maxOutputBytes: 1024,
				timeoutMs: 20_000,
			});
			if (r.exitCode !== 0) return null;
			const kb = Number(r.stdout.toString("utf8").split(/\s/)[0]);
			return Number.isFinite(kb) ? Math.round(kb / 1024) : null;
		} catch {
			return null;
		}
	}

	/** Seconds since galopin last did something (its activity file), or null when it cannot be told. */
	private async activityAgeSeconds(env: MachineEnv): Promise<number | null> {
		if (!env.containerId) return null;
		try {
			const r = await this.docker.exec(env.containerId, {
				cmd: ["stat", "-c", "%Y", ACTIVITY_FILE],
				user: this.config.machines.user,
				maxOutputBytes: 256,
				timeoutMs: 10_000,
			});
			if (r.exitCode !== 0) return null;
			const mtime = Number(r.stdout.toString("utf8").trim());
			return Number.isFinite(mtime) ? Math.max(0, this.now() / 1000 - mtime) : null;
		} catch {
			return null;
		}
	}

	private async enrolled(env: MachineEnv): Promise<boolean> {
		if (!env.containerId) return false;
		try {
			const r = await this.docker.exec(env.containerId, {
				cmd: ["test", "-s", CREDENTIALS_FILE],
				user: this.config.machines.user,
				maxOutputBytes: 64,
				timeoutMs: 10_000,
			});
			return r.exitCode === 0;
		} catch {
			return false;
		}
	}

	/**
	 * Once galopin has enrolled, the container that carried the one-time code is replaced by one
	 * without it (same volume, same limits): the code is spent by then, but it should not stay in
	 * the environment of a process that runs an agent either.
	 */
	async settle(owner: string, id: string, actor = "reaper"): Promise<boolean> {
		const env = this.envs.get(keyOf(owner, id));
		if (!env || env.state !== "running" || !env.enrolmentInEnv || env.busy) return false;
		if (!(await this.enrolled(env))) return false;
		env.busy = true;
		// The swap passes through "stopped" for a moment; a status read in that window must not
		// show a freshly made environment as stopped (it read as idle-stopped, C210).
		env.settling = true;
		try {
			await this.removeContainer(env);
			await this.launch(env);
		} catch (err) {
			// Read only once stopped: when the old container is gone and no new one runs, nobody stopped it.
			env.exited = true;
			this.audit.write({
				action: "machine.settle",
				outcome: "failure",
				lease: env.id,
				kind: KIND_MACHINE,
				owner,
				actor,
				detail: { error: String(err).slice(0, 200) },
			});
			return false;
		} finally {
			env.busy = false;
			env.settling = false;
		}
		this.audit.write({
			action: "machine.settle",
			outcome: "success",
			lease: env.id,
			kind: KIND_MACHINE,
			owner,
			actor,
			detail: {},
		});
		return true;
	}

	/** A quick pass over machines still carrying their enrolment code: replaces the container of each that has enrolled. */
	async settleAll(): Promise<number> {
		let n = 0;
		for (const env of [...this.envs.values()]) {
			if (
				env.state === "running" &&
				env.enrolmentInEnv &&
				!env.busy &&
				(await this.settle(env.owner, env.id))
			)
				n++;
		}
		return n;
	}

	/** One pass of the reaper: settle freshly enrolled machines, stop idle ones (volumes are kept). */
	async reap(): Promise<{ settled: number; stopped: number }> {
		let settled = 0;
		let stopped = 0;
		const idleMs = this.config.machines.idleMinutes * 60_000;
		for (const env of [...this.envs.values()]) {
			await this.sync(env);
			if (env.state !== "running" || env.busy) continue;
			if (await this.settle(env.owner, env.id)) {
				settled++;
				continue;
			}
			const age = await this.activityAgeSeconds(env);
			const since = Math.min(
				age === null ? Infinity : age * 1000,
				this.now() - (env.startedAt ?? env.createdAt)
			);
			if (since > idleMs) {
				try {
					await this.stop(env.owner, env.id, "idle", "reaper");
					stopped++;
				} catch {
					/* retried on the next pass */
				}
			}
		}
		return { settled, stopped };
	}

	private imageCache: { at: number; value: ConfiguredImage } | null = null;

	/**
	 * The image a start would make a machine from (`SANDBOX_MACHINE_IMAGE`), as the host has it: its
	 * id and the galopin version inside (the `galopin.version` label, else the tag). Read-only
	 * (image inspect, never a pull) and cached for a minute. Every field is null when unknown.
	 */
	async configuredImage(): Promise<ConfiguredImage> {
		const ref = this.config.machines.image;
		if (this.imageCache && this.now() - this.imageCache.at < 60_000) return this.imageCache.value;
		let id: string | null = null;
		let label: string | null = null;
		try {
			const info = await this.docker.inspectImage(ref);
			id = info?.Id ?? null;
			label = info?.Config?.Labels?.["galopin.version"] ?? null;
		} catch {
			/* unknown: reported as null, and not cached */
			return { ref, id: null, version: versionOfTag(ref) };
		}
		const value = { ref, id, version: label?.trim() || versionOfTag(ref) };
		this.imageCache = { at: this.now(), value };
		return value;
	}

	/** The owner's environments, oldest first; nothing of anyone else's. */
	async list(owner: string, withUsage = true) {
		this.checkOwner(owner);
		const mine = this.ownedBy(owner).sort((a, b) => a.createdAt - b.createdAt);
		return Promise.all(mine.map((e) => this.view(owner, e.id, withUsage)));
	}

	async view(owner: string, id: string, withUsage = true) {
		const env = this.get(owner, id);
		await this.sync(env);
		const m = this.config.machines;
		const live = withUsage ? await this.volumeUsageMb(env) : null;
		if (live !== null) env.lastUsageMb = live;
		const usage = live ?? env.lastUsageMb;
		const age = withUsage && env.state === "running" ? await this.activityAgeSeconds(env) : null;
		const configured = await this.configuredImage();
		let runningId: string | null = null;
		if (env.containerId) {
			try {
				runningId = (await this.docker.inspect(env.containerId))?.Image ?? null;
			} catch {
				/* unknown */
			}
		}
		return {
			id: env.id,
			kind: KIND_MACHINE,
			owner: env.owner,
			state: env.settling ? "running" : env.state,
			runtime: P_RUNTIME,
			created_at: new Date(env.createdAt).toISOString(),
			started_at: env.startedAt === null ? null : new Date(env.startedAt).toISOString(),
			enrolment_in_env: env.settling ? true : env.enrolmentInEnv,
			// Stop and delete are refused (409 environment_busy) while this is true, so Cerea can say
			// so before it takes anything away.
			creating: env.settling ? true : this.isCreating(env),
			exited: !env.settling && env.state === "stopped" && env.exited,
			idle_stop_minutes: m.idleMinutes,
			idle_seconds: age === null ? null : Math.round(age),
			limits: { memory_mb: m.memoryMb, cpus: m.cpus, pids: m.pids, disk_mb: m.diskMb },
			usage: { disk_mb: usage },
			// What a restart would give (the configured image) against what runs now. A restart makes
			// the container from the configured image, so Cerea offers "restart to update" only when
			// configured_version is newer than the running galopin.
			image: {
				configured_id: configured.id,
				configured_version: configured.version,
				running_id: runningId,
			},
		};
	}

	/** For /v1/health: whether class P can run here, said without naming anyone. */
	async health() {
		return {
			enabled: this.config.machinesEnabled,
			runtime: P_RUNTIME,
			runsc_registered: await this.runscRegistered(),
			// Whether the machines network is isolated: "no" means no environment can start until the operator
			// recreates it (the reason says whether it is not isolated, missing or could not be read).
			network_isolated: (await this.networkState()).ok,
			network_check: (await this.networkState()).reason,
			environments: this.envs.size,
			ready: this.adopted,
			// The galopin version a machine started now would run: the operator's to keep current.
			image: { version: (await this.configuredImage()).version },
		};
	}

	/** Test seam: the table's keys (owner/environment id). */
	keys(): string[] {
		return [...this.envs.keys()];
	}
}

export interface ConfiguredImage {
	ref: string;
	id: string | null;
	version: string | null;
}

/** `galopin-hosted:0.74.0` or `...:v0.74.0` gives 0.74.0; a digest, `edge` or no tag gives null. */
export function versionOfTag(ref: string): string | null {
	const tag = ref.slice(ref.lastIndexOf("/") + 1).split("@")[0];
	const m = /:v?(\d+\.\d+\.\d+)(?:-[\w.]+)?$/.exec(tag);
	return m ? m[1] : null;
}

export function isMachineLabels(labels: Record<string, string> | null | undefined): boolean {
	return labels?.[LABEL_KIND] === KIND_MACHINE && labels?.[LABEL_VOLUME] !== undefined;
}
