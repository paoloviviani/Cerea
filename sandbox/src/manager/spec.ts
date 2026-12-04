import { P_RUNTIME, type ManagerConfig, type LeaseLimits, type Reservation } from "./config.ts";
import {
	LABEL_INSTANCE,
	LABEL_KIND,
	LABEL_LEASE,
	LABEL_MANAGED,
	LABEL_OWNER,
	LABEL_VOLUME,
	KIND_MACHINE,
	MACHINE_HOME,
	NAME_PREFIX,
} from "../shared/labels.ts";
import { WORKSPACE } from "./paths.ts";

/** What a lease reserves: the configured reservation, never more than the lease's own limit. */
export function leaseReservation(config: ManagerConfig, limits: LeaseLimits): Reservation {
	return {
		memoryMb: Math.min(config.reservation.memoryMb, limits.memoryMb),
		cpus: Math.min(config.reservation.cpus, limits.cpus),
	};
}

/** Docker's relative CPU weight: 1024 is one CPU's worth (its minimum is 2). */
export function cpuShares(cpus: number): number {
	return Math.max(2, Math.round(cpus * 1024));
}

/** The soft memory limit in whole MB (rounded down), never above the hard one and never below 1 MB. */
export function reservationBytes(reservationMb: number, limitMb: number): number {
	const mb = Math.max(1, Math.min(Math.floor(reservationMb), Math.floor(limitMb)));
	return Math.min(mb * 1024 * 1024, Math.floor(limitMb * 1024 * 1024));
}

export function containerName(leaseId: string): string {
	return `${NAME_PREFIX}${leaseId}`;
}

/**
 * The Docker create body of an `exec` sandbox. The hardening is all here and the socket proxy
 * re-checks it (a manager that is compromised or has a bug still cannot ask for less):
 * - the runtime (gVisor `runsc` by default), a non-root user, a read-only root file system;
 * - a small tmpfs workspace and /tmp, no volumes, no bind mounts, nothing from the host;
 * - every capability dropped, no-new-privileges, no swap, memory, CPU and pid limits, a soft
 *   reservation (memory and CPU shares), and the operator's shared cgroup slice when one is set;
 * - no network at all.
 */
export function execContainerSpec(
	config: ManagerConfig,
	lease: { id: string; owner: string; kind: string },
	limits: LeaseLimits,
	reservation: Reservation = leaseReservation(config, limits)
): Record<string, unknown> {
	const [uid, gid] = config.user.split(":");
	const tmpOpts = (mb: number, mode: string, exec: boolean) =>
		`rw,nosuid,nodev,${exec ? "exec" : "noexec"},size=${mb}m,uid=${uid},gid=${gid ?? uid},mode=${mode}`;
	return {
		Image: config.execImage,
		Entrypoint: ["sleep", "infinity"],
		Cmd: [],
		User: config.user,
		WorkingDir: WORKSPACE,
		Env: [
			`HOME=${WORKSPACE}`,
			"TMPDIR=/tmp",
			"PYTHONDONTWRITEBYTECODE=1",
			"PYTHONUNBUFFERED=1",
			"MPLCONFIGDIR=/tmp/mpl",
		],
		Labels: {
			[LABEL_MANAGED]: "1",
			[LABEL_INSTANCE]: config.instance,
			[LABEL_LEASE]: lease.id,
			[LABEL_OWNER]: lease.owner,
			[LABEL_KIND]: lease.kind,
		},
		StopTimeout: 2,
		HostConfig: {
			Runtime: config.runtime,
			NetworkMode: "none",
			ReadonlyRootfs: true,
			CapDrop: ["ALL"],
			SecurityOpt: ["no-new-privileges"],
			Privileged: false,
			Init: true,
			IpcMode: "private",
			Memory: Math.floor(limits.memoryMb * 1024 * 1024),
			MemorySwap: Math.floor(limits.memoryMb * 1024 * 1024),
			MemoryReservation: reservationBytes(reservation.memoryMb, limits.memoryMb),
			CpuShares: cpuShares(reservation.cpus),
			...(config.cgroupParent ? { CgroupParent: config.cgroupParent } : {}),
			NanoCpus: Math.round(limits.cpus * 1e9),
			PidsLimit: limits.pids,
			Tmpfs: {
				[WORKSPACE]: tmpOpts(limits.workspaceMb, "0700", true),
				"/tmp": tmpOpts(64, "1777", false),
			},
			Ulimits: [{ Name: "nofile", Soft: 1024, Hard: 1024 }],
		},
	};
}

/** The environment variables a hosted machine is given: nothing else is ever set (the socket proxy re-checks the list). */
export const MACHINE_ENV_NAMES = [
	"HOME",
	"TMPDIR",
	"GALOPIN_CEREA_URL",
	"GALOPIN_ENROL_CODE",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"http_proxy",
	"https_proxy",
	"ALL_PROXY",
	"all_proxy",
	"NO_PROXY",
	"no_proxy",
	"NODE_USE_ENV_PROXY",
] as const;

export interface Enrolment {
	/** The one-time enrolment code Cerea minted (`cenrol_…`). Passed at first start only. */
	code: string;
	/** Cerea's address as the machine reaches it (through the egress proxy). */
	url: string;
}

/**
 * The Docker create body of a hosted machine (class P). Hardening that cannot be switched off:
 * - the runtime is the constant `P_RUNTIME` (gVisor); nothing in `config` can change it;
 * - the only network is the internal one whose only other member is the egress proxy;
 * - non-root, read-only root file system, every capability dropped, no-new-privileges, no swap;
 * - one named volume at /home/galopin (the home and the workspaces), a small tmpfs /tmp and /run;
 * - no Docker socket, no host bind mounts, no devices, no privileged mode.
 * The enrolment code is in `Env` only for the first start; a settled machine is created without it.
 */
export function machineContainerSpec(
	config: ManagerConfig,
	env: { id: string; owner: string; volume: string },
	enrolment?: Enrolment
): Record<string, unknown> {
	const m = config.machines;
	const [uid, gid] = m.user.split(":");
	const tmp = (mb: number, mode: string) =>
		`rw,nosuid,nodev,exec,size=${mb}m,uid=${uid},gid=${gid ?? uid},mode=${mode}`;
	const proxy = m.egressProxyUrl;
	const vars = [
		`HOME=${MACHINE_HOME}`,
		"TMPDIR=/tmp",
		`HTTP_PROXY=${proxy}`,
		`HTTPS_PROXY=${proxy}`,
		`http_proxy=${proxy}`,
		`https_proxy=${proxy}`,
		// Tools that read only ALL_PROXY (curl for other schemes, some package managers, python's requests).
		`ALL_PROXY=${proxy}`,
		`all_proxy=${proxy}`,
		"NO_PROXY=",
		"no_proxy=",
		// Node 24 reads the proxy variables only when asked: opencode and node tools then follow them.
		"NODE_USE_ENV_PROXY=1",
	];
	if (enrolment) {
		vars.push(`GALOPIN_CEREA_URL=${enrolment.url}`, `GALOPIN_ENROL_CODE=${enrolment.code}`);
	}
	return {
		Image: m.image,
		User: m.user,
		WorkingDir: MACHINE_HOME,
		Env: vars,
		Labels: {
			[LABEL_MANAGED]: "1",
			[LABEL_INSTANCE]: config.instance,
			[LABEL_LEASE]: env.id,
			[LABEL_OWNER]: env.owner,
			[LABEL_KIND]: KIND_MACHINE,
			[LABEL_VOLUME]: env.volume,
		},
		StopTimeout: 10,
		HostConfig: {
			Runtime: P_RUNTIME,
			NetworkMode: m.network,
			ReadonlyRootfs: true,
			CapDrop: ["ALL"],
			SecurityOpt: ["no-new-privileges"],
			Privileged: false,
			Init: true,
			IpcMode: "private",
			Memory: Math.floor(m.memoryMb * 1024 * 1024),
			MemorySwap: Math.floor(m.memoryMb * 1024 * 1024),
			MemoryReservation: Math.floor((m.memoryMb * 1024 * 1024) / 2),
			CpuShares: cpuShares(m.cpus),
			...(config.cgroupParent ? { CgroupParent: config.cgroupParent } : {}),
			NanoCpus: Math.round(m.cpus * 1e9),
			PidsLimit: m.pids,
			ShmSize: Math.floor(m.shmMb * 1024 * 1024),
			Mounts: [{ Type: "volume", Source: env.volume, Target: MACHINE_HOME, ReadOnly: false }],
			Tmpfs: { "/tmp": tmp(512, "1777"), "/run": tmp(16, "0755") },
			Ulimits: [{ Name: "nofile", Soft: 65536, Hard: 65536 }],
		},
	};
}
