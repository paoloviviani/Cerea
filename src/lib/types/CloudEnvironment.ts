import type { ObjectId } from "mongodb";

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
	/** One per user: unique. */
	userId: ObjectId;
	/** The machine id galopin dials the link with; Cerea names it at mint time. */
	machineId: string;
	name: string;
	/** What Cerea last asked of the manager; the live state is the manager's and the link's. */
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
	userId: ObjectId;
	environmentId: ObjectId;
	machineId: string;
	machineName: string;
	sub: string;
	/** Seconds since epoch. */
	exp: number;
	expireAt: Date;
}
