import type { ObjectId } from "mongodb";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/**
 * A hosted agent environment ("cloud environment", ADR 0130): one galopin with opencode in a
 * gVisor container the sandbox manager runs for one user. Cerea keeps who owns it, what it is
 * called on the wire and the two secrets' hashes; the container's volume is the manager's.
 *
 * Neither secret is ever stored in the clear. `enrolment` is the one-time code handed to the
 * container at first start (10 minutes, one use); `credential` is what the code is traded for,
 * the environment's own refresh credential, valid only at the cloud token endpoint.
 */
export interface CloudEnvironment {
	_id: ObjectId;
	/** A user may have several (up to the operator's limit). */
	userId: OwnerKey;
	/** 1, 2, 3, …: the lowest place of this user's not taken; unique per user, so two creates cannot both take the last one. */
	slot?: number;
	/** The machine id galopin dials the link with; Cerea names it at mint time. */
	machineId: string;
	name: string;
	/** What Cerea last asked of the manager (`creating` while a create or a start is in flight); the live state is the manager's and the link's. */
	status: "creating" | "running" | "stopped" | "failed";
	enrolment?: {
		/** sha256 of the code. */
		codeHash: string;
		mintedAt: Date;
		expiresAt: Date;
		usedAt?: Date;
	};
	credential?: {
		/** sha256 of the secret part of `cenv_<id>.<secret>`. */
		hash: string;
		createdAt: Date;
		revokedAt?: Date;
	};
	enrolledAt?: Date;
	/** When the container was last asked to run (create, start): the creation window counts from here. Absent on rows from before 0.72: createdAt. */
	startedAt?: Date;
	lastError?: string;
	createdAt: Date;
	updatedAt: Date;
}

/**
 * An access token Cerea handed to an environment (the user's own, from their background grant),
 * kept by hash for its lifetime so the machine link can tell it from any other bearer. Expires by
 * TTL index. Binds the token to one machine id and one user.
 */
export interface CloudEnvToken {
	_id: ObjectId;
	tokenHash: string;
	userId: OwnerKey;
	environmentId: ObjectId;
	machineId: string;
	machineName: string;
	sub: string;
	/** Seconds since epoch. */
	exp: number;
	expireAt: Date;
}

/**
 * A machine the manager still has to remove after its account was erased or merged, or its create failed
 * (`server/code/cloud/removals.ts`). Deliberately not tied to the account: erasure keeps it.
 */
export interface CloudRemoval {
	/** The environment's id. */
	_id: ObjectId;
	/** The owner string the manager was given. */
	owner: string;
	createdAt: Date;
	attempts: number;
	lastTriedAt?: Date;
	/** When it is due, and while being tried, until when it is one instance's. */
	nextTryAt: Date;
}

/** What a new environment is called when the user gives no name; the server and the panel agree on it. */
export const CLOUD_ENV_NAME = "Cloud environment";

/** The name the next environment gets: "Cloud environment" for place 1, "Cloud environment 2" for place 2, ... */
export function cloudDefaultName(slot: number): string {
	return slot <= 1 ? CLOUD_ENV_NAME : `${CLOUD_ENV_NAME} ${slot}`;
}

/** What the API tells the signed-in user about one of their cloud environments (the UI reads the same shape). */
export interface Availability {
	enabled: boolean;
	/** Why it is off: the operator never deployed it, or the administrator turned it off. */
	reason: "not_deployed" | "admin_off" | null;
	manager: { reachable: boolean; runscRegistered: boolean; ready: boolean } | null;
	/** Whether an environment of this user would reach the gateway: their background grant is what mints its tokens. */
	gatewayAccess: { available: boolean; reason: "sign_in_again" | "no_gateway" | null };
	/** How many environments one user may have (the operator's setting), and how many this user has. */
	limit: number;
	used: number;
	environments: EnvironmentView[];
}

export interface EnvironmentView {
	id: string;
	/** The place (1, 2, 3, ...) it holds among its user's environments: null for one made before places existed. */
	slot: number | null;
	name: string;
	/** starting: made, not yet connected; ready: connected; stopped; failed. */
	state: "starting" | "ready" | "stopped" | "failed";
	/**
	 * Being created: Stop and Delete are refused (409 `environment_busy`) until it is ready. Only for
	 * the first ten minutes after its start, or fifteen while the manager is still making it, so one that never comes up is
	 * never trapped.
	 */
	creating: boolean;
	/** Why a stopped environment cannot be started now: the administrator turned the feature off, or the operator did. */
	note: "admin_off" | "not_deployed" | null;
	/** Who stopped it: the user (Stop), or the idle timer; null while it runs, or when it ended by itself. */
	stopped: "user" | "idle" | null;
	deviceId: string | null;
	machine: {
		state: "running" | "stopped";
		diskMb: number | null;
		limits: { memoryMb: number | null; cpus: number | null; diskMb: number | null };
		idleStopMinutes: number | null;
		/** What a restart would give: the galopin in the image the sandbox host is set to run, and whether that image is not the one running now. Null: the manager does not say (older), so no update is offered. */
		restartImage: { galopinVersion: string | null; differsFromRunning: boolean | null };
	} | null;
	createdAt: string;
	error: string | null;
}
