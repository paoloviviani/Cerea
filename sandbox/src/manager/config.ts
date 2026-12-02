/**
 * The manager's settings, all from the environment. Every number has a default sized for a small
 * box (see docs/sandboxes.md, "Sizing") and a maximum a request may not pass.
 */
import { isSliceName } from "../shared/slice.ts";

export const DEFAULT_EXEC_IMAGE =
	"python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90";

export interface LeaseLimits {
	memoryMb: number;
	cpus: number;
	pids: number;
	workspaceMb: number;
	/** Default wall-time cap of one exec call. */
	timeoutSeconds: number;
	/** stdout + stderr of one exec call; more is cut and the call is marked truncated. */
	maxOutputBytes: number;
	/** A lease with no call for this long is released. */
	idleSeconds: number;
}

/** What a lease is promised: counted against the totals, and passed to Docker as soft limits. */
export interface Reservation {
	memoryMb: number;
	cpus: number;
}

/**
 * Class P (hosted machines, ADR 0130). Every number has a default and a ceiling the operator sets;
 * a request never names a limit. There is no runtime setting here on purpose: class P runs under
 * gVisor (`runsc`) and nothing in the environment can change that (see `P_RUNTIME`).
 */
export interface MachineSettings {
	image: string;
	/** The internal Docker network P containers join: the egress proxy is its only way out. */
	network: string;
	/** Where P containers send HTTP(S): the egress proxy's address on that network. */
	egressProxyUrl: string;
	user: string;
	memoryMb: number;
	cpus: number;
	pids: number;
	/** Soft cap on the volume: reported, and a start is refused above it (a local volume has no hard cap). */
	diskMb: number;
	shmMb: number;
	/** Stopped (volume kept) after this long with no galopin activity. */
	idleMinutes: number;
	maxEnvironments: number;
	/** The most environments one owner may hold (`SANDBOX_MACHINES_PER_USER`), within `maxEnvironments`. */
	perUser: number;
	/** How often the reaper looks at running environments. */
	probeSeconds: number;
}

export interface ManagerConfig {
	token: string;
	host: string;
	port: number;
	docker: { url?: string; socketPath?: string };
	instance: string;
	runtime: string;
	allowRunc: boolean;
	machinesEnabled: boolean;
	/** Class E (`execute_code` leases) on this instance. On unless `SANDBOX_EXEC_ENABLED=false` (ADR 0134). */
	execEnabled: boolean;
	execImage: string;
	user: string;
	defaults: LeaseLimits;
	maxima: LeaseLimits & { lifetimeSeconds: number; execTimeoutSeconds: number };
	/** Per-lease reservation, at most the lease's limit (a lease with a lower limit reserves that). */
	reservation: Reservation;
	/** Totals over the reservations of all leases; null is no limit. */
	totals: { memoryMb: number | null; cpus: number | null };
	/** The systemd slice every sandbox is placed under (a shared hard cap), or null. */
	cgroupParent: string | null;
	maxLeases: number;
	maxLeasesPerOwner: number;
	warmPoolSize: number;
	maxFileBytes: number;
	maxConcurrentExecsPerLease: number;
	/** Requests in flight at once, all routes; more get 503 before their body is read. */
	maxInflight: number;
	/** File transfers in flight at once (each buffers up to maxFileBytes several times over). */
	maxFileTransfers: number;
	reapIntervalSeconds: number;
	auditLog: string;
	machines: MachineSettings;
}

/**
 * The runtime of every class P container. A constant, not a setting: `SANDBOX_RUNTIME` and
 * `SANDBOX_ALLOW_RUNC` apply to class E only, and no environment variable, test or debug flag
 * reaches this value. The socket proxy checks it again.
 */
export const P_RUNTIME = "runsc";

type Env = Record<string, string | undefined>;

function num(env: Env, key: string, fallback: number, min = 1): number {
	const raw = env[key];
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < min) throw new Error(`${key} must be a number >= ${min}`);
	return n;
}

/** An optional number: unset or empty is null. */
function optNum(env: Env, key: string, min: number): number | null {
	const raw = env[key];
	if (raw === undefined || raw.trim() === "") return null;
	return num(env, key, min, min);
}

function flag(env: Env, key: string): boolean {
	return (env[key] ?? "").trim().toLowerCase() === "true";
}

export class ConfigError extends Error {}

function execEnabled(env: Env): boolean {
	const raw = (env.SANDBOX_EXEC_ENABLED ?? "").trim().toLowerCase();
	if (raw === "" || raw === "true") return true;
	if (raw === "false") return false;
	throw new ConfigError("SANDBOX_EXEC_ENABLED must be true or false (empty means true)");
}

export function loadConfig(env: Env = process.env): ManagerConfig {
	const token = env.SANDBOX_MANAGER_TOKEN ?? "";
	if (token.length < 16) {
		throw new ConfigError(
			"SANDBOX_MANAGER_TOKEN is empty or shorter than 16 characters: the manager never starts without a service token"
		);
	}
	const runtime = (env.SANDBOX_RUNTIME || "runsc").trim();
	const allowRunc = flag(env, "SANDBOX_ALLOW_RUNC");
	if (runtime !== "runsc" && !(runtime === "runc" && allowRunc)) {
		throw new ConfigError(
			`SANDBOX_RUNTIME=${runtime} is refused: only runsc (gVisor), or runc with SANDBOX_ALLOW_RUNC=true (development and tests only)`
		);
	}
	const defaults: LeaseLimits = {
		memoryMb: num(env, "SANDBOX_EXEC_MEMORY_MB", 1024),
		cpus: num(env, "SANDBOX_EXEC_CPUS", 1, 0.1),
		pids: num(env, "SANDBOX_EXEC_PIDS", 256),
		workspaceMb: num(env, "SANDBOX_EXEC_WORKSPACE_MB", 256),
		timeoutSeconds: num(env, "SANDBOX_EXEC_TIMEOUT_SECONDS", 30),
		maxOutputBytes: num(env, "SANDBOX_EXEC_MAX_OUTPUT_BYTES", 262_144),
		idleSeconds: num(env, "SANDBOX_IDLE_SECONDS", 1200),
	};
	const totals = {
		memoryMb: optNum(env, "SANDBOX_TOTAL_MEMORY_MB", 1),
		cpus: optNum(env, "SANDBOX_TOTAL_CPUS", 0.1),
	};
	for (const [what, limit, total, limitVar, totalVar] of [
		[
			"memory",
			defaults.memoryMb,
			totals.memoryMb,
			"SANDBOX_EXEC_MEMORY_MB",
			"SANDBOX_TOTAL_MEMORY_MB",
		],
		["CPU", defaults.cpus, totals.cpus, "SANDBOX_EXEC_CPUS", "SANDBOX_TOTAL_CPUS"],
	] as const) {
		if (total !== null && limit > total) {
			throw new ConfigError(
				`one sandbox's ${what} limit (${limitVar}=${limit}) is above the shared total (${totalVar}=${total}): lower the limit or raise the total`
			);
		}
	}
	// An unset maximum never exceeds the total: a small box need not lower both.
	const maxima = {
		memoryMb: num(env, "SANDBOX_EXEC_MAX_MEMORY_MB", Math.min(2048, totals.memoryMb ?? 2048)),
		cpus: num(env, "SANDBOX_EXEC_MAX_CPUS", Math.min(2, totals.cpus ?? 2), 0.1),
		pids: num(env, "SANDBOX_EXEC_MAX_PIDS", 1024),
		workspaceMb: num(env, "SANDBOX_EXEC_MAX_WORKSPACE_MB", 1024),
		timeoutSeconds: num(env, "SANDBOX_EXEC_MAX_TIMEOUT_SECONDS", 300),
		execTimeoutSeconds: num(env, "SANDBOX_EXEC_MAX_TIMEOUT_SECONDS", 300),
		maxOutputBytes: num(env, "SANDBOX_EXEC_MAX_OUTPUT_BYTES_CAP", 1_048_576),
		idleSeconds: num(env, "SANDBOX_MAX_IDLE_SECONDS", 3600),
		lifetimeSeconds: num(env, "SANDBOX_MAX_LIFETIME_SECONDS", 14_400),
	};
	for (const k of Object.keys(defaults) as (keyof LeaseLimits)[]) {
		if (defaults[k] > maxima[k]) {
			throw new ConfigError(
				`the default for ${k} is above its maximum: lower it or raise the maximum`
			);
		}
	}
	const reservation: Reservation = {
		memoryMb: num(env, "SANDBOX_EXEC_MEMORY_RESERVATION_MB", defaults.memoryMb),
		cpus: num(env, "SANDBOX_EXEC_CPU_RESERVATION", defaults.cpus, 0.1),
	};
	if (reservation.memoryMb > defaults.memoryMb) {
		throw new ConfigError(
			`SANDBOX_EXEC_MEMORY_RESERVATION_MB (${reservation.memoryMb}) is above the memory limit SANDBOX_EXEC_MEMORY_MB (${defaults.memoryMb})`
		);
	}
	if (reservation.cpus > defaults.cpus) {
		throw new ConfigError(
			`SANDBOX_EXEC_CPU_RESERVATION (${reservation.cpus}) is above the CPU limit SANDBOX_EXEC_CPUS (${defaults.cpus})`
		);
	}
	for (const [what, limit, total, limitVar, totalVar] of [
		[
			"memory",
			maxima.memoryMb,
			totals.memoryMb,
			"SANDBOX_EXEC_MAX_MEMORY_MB",
			"SANDBOX_TOTAL_MEMORY_MB",
		],
		["CPU", maxima.cpus, totals.cpus, "SANDBOX_EXEC_MAX_CPUS", "SANDBOX_TOTAL_CPUS"],
	] as const) {
		if (total !== null && limit > total) {
			throw new ConfigError(
				`one sandbox's ${what} limit (${limitVar}=${limit}) is above the shared total (${totalVar}=${total}): lower the limit or raise the total`
			);
		}
	}
	const cgroupParent = (env.SANDBOX_CGROUP_PARENT ?? "").trim() || null;
	if (cgroupParent !== null && !isSliceName(cgroupParent)) {
		throw new ConfigError(
			"SANDBOX_CGROUP_PARENT must be the name of a systemd slice, such as cerea-sandbox.slice (letters, digits, _ . - and a .slice ending)"
		);
	}
	const instance = (env.SANDBOX_INSTANCE || "cerea").trim();
	const machines: MachineSettings = {
		image: (env.SANDBOX_MACHINE_IMAGE ?? "").trim(),
		network: (env.SANDBOX_MACHINES_NETWORK || `${instance}_sandbox-machines`).trim(),
		egressProxyUrl: (env.SANDBOX_EGRESS_PROXY_URL || "http://sandbox-egress:3128").trim(),
		user: "1000:1000",
		memoryMb: num(env, "SANDBOX_MACHINE_MEMORY_MB", 4096, 512),
		cpus: num(env, "SANDBOX_MACHINE_CPUS", 2, 0.1),
		pids: num(env, "SANDBOX_MACHINE_PIDS", 1024, 64),
		diskMb: num(env, "SANDBOX_MACHINE_DISK_MB", 10_240, 256),
		shmMb: num(env, "SANDBOX_MACHINE_SHM_MB", 512, 64),
		idleMinutes: num(env, "SANDBOX_MACHINE_IDLE_MINUTES", 60, 1),
		maxEnvironments: num(env, "SANDBOX_MACHINES_MAX", 20),
		perUser: num(env, "SANDBOX_MACHINES_PER_USER", 3, 1),
		probeSeconds: num(env, "SANDBOX_MACHINE_PROBE_SECONDS", 60, 1),
	};
	// No default image: a version baked in here would go stale. The kit names it.
	if (flag(env, "SANDBOX_MACHINES_ENABLED") && !machines.image) {
		throw new ConfigError(
			"SANDBOX_MACHINES_ENABLED=true needs SANDBOX_MACHINE_IMAGE (the galopin-hosted image)"
		);
	}
	if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(machines.network)) {
		throw new ConfigError("SANDBOX_MACHINES_NETWORK is not a Docker network name");
	}
	if (!/^https?:\/\/[^\s/]+$/.test(machines.egressProxyUrl)) {
		throw new ConfigError("SANDBOX_EGRESS_PROXY_URL must be http://host:port");
	}
	const dockerUrl = env.SANDBOX_DOCKER_URL || "http://sandbox-socket-proxy:2375";
	return {
		token,
		host: env.SANDBOX_MANAGER_HOST || "0.0.0.0",
		port: num(env, "SANDBOX_MANAGER_PORT", 8080),
		docker: env.SANDBOX_DOCKER_SOCKET
			? { socketPath: env.SANDBOX_DOCKER_SOCKET }
			: { url: dockerUrl },
		instance,
		runtime,
		allowRunc,
		machinesEnabled: flag(env, "SANDBOX_MACHINES_ENABLED"),
		// On by default (every existing install keeps it); only an explicit `false` turns it off, so an
		// instance can serve cloud environments alone. A mistyped value is refused, not read as on.
		execEnabled: execEnabled(env),
		execImage: (env.SANDBOX_EXEC_IMAGE || DEFAULT_EXEC_IMAGE).trim(),
		user: env.SANDBOX_USER || "65534:65534",
		defaults,
		maxima,
		reservation,
		totals,
		cgroupParent,
		maxLeases: num(env, "SANDBOX_MAX_LEASES", 8),
		maxLeasesPerOwner: num(env, "SANDBOX_MAX_LEASES_PER_OWNER", 3),
		warmPoolSize: num(env, "SANDBOX_WARM_POOL_SIZE", 0, 0),
		maxFileBytes: num(env, "SANDBOX_MAX_FILE_BYTES", 8_388_608),
		maxConcurrentExecsPerLease: num(env, "SANDBOX_MAX_CONCURRENT_EXECS", 4),
		maxInflight: num(env, "SANDBOX_MAX_INFLIGHT", 16),
		maxFileTransfers: num(env, "SANDBOX_MAX_FILE_TRANSFERS", 4),
		reapIntervalSeconds: num(env, "SANDBOX_REAP_INTERVAL_SECONDS", 15),
		auditLog: env.SANDBOX_AUDIT_LOG ?? "/var/lib/sandbox/audit.jsonl",
		machines,
	};
}
