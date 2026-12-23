/**
 * The containers and volumes that the sandbox manager has not removed yet: of erased or merged
 * accounts, of a create that failed after they may have been made, and of a delete the manager
 * answered before it had read its machines back. A row is written before the environment row goes and stays until the manager has removed the
 * machine, so nothing is forgotten while cloud environments are off or the manager does not answer.
 * A row holds only what the manager needs to remove it: the environment id and the owner string.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { claim, every, type JobFields } from "#lib/server/jobs/index.ts";
import { cloudSettings } from "#lib/server/sandbox/cloudBoot.ts";
import { SandboxClient, SandboxError } from "#lib/server/sandbox/client.ts";
import { machinesDeployed } from "./settings";

const PASS_MS = 60_000;
/** The first retry, doubled after each failure up to the longest wait. It never gives up. */
const RETRY_FIRST_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;
/** How long one instance has a row to itself: longer than the manager's delete call can take. */
const LEASE_MS = 5 * 60_000;
/** The caller (an erasure, a sign-in merge, a failed create, a delete) waits this long for the manager, then leaves the rest to the pass. */
const INLINE_WAIT_MS = 5_000;

/** `nextTryAt` is both when the row is due and, while an instance works on it, its lease. */
const FIELDS: JobFields = { until: "nextTryAt", attempts: "attempts" };

function retryAfter(attempts: number): number {
	return Math.min(RETRY_FIRST_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
}

/** True when the machine is gone. */
async function removeMachine(id: ObjectId, owner: string, timeoutMs?: number): Promise<boolean> {
	const config = cloudSettings().config;
	if (!config) return false;
	const client = new SandboxClient(config);
	// A manager that has just started answers 404 for every machine until it has read them back, so a
	// 404 means "gone" only if it was ready before being asked.
	const health = await client.health().catch(() => null);
	if (!health) return false;
	try {
		await client.deleteMachine(owner, id.toHexString(), { timeoutMs });
		return true;
	} catch (err) {
		return (
			health.machines_detail?.ready !== false &&
			err instanceof SandboxError &&
			(err.status === 404 || err.code === "no_such_machine")
		);
	}
}

/**
 * Records that the environment's machine is to be removed, then tries once, briefly. Call before
 * deleting the environment row. A failure here is the database's, and is thrown.
 */
export async function removeCloudMachine(id: ObjectId, owner: string): Promise<void> {
	const now = new Date();
	const deployed = machinesDeployed();
	await collections.cloudRemovals.updateOne(
		{ _id: id },
		{
			$setOnInsert: { owner, createdAt: now, attempts: 0 },
			// Held back from the pass while the try below runs.
			$set: { nextTryAt: deployed ? new Date(now.getTime() + LEASE_MS) : now },
		},
		{ upsert: true }
	);
	if (deployed) {
		if (await removeMachine(id, owner, INLINE_WAIT_MS)) {
			await collections.cloudRemovals.deleteOne({ _id: id });
			return;
		}
		await collections.cloudRemovals.updateOne(
			{ _id: id },
			{
				$set: { nextTryAt: new Date(Date.now() + retryAfter(1)), lastTriedAt: new Date() },
				$inc: { attempts: 1 },
			}
		);
	}
	logger.warn(
		{ environmentId: id.toHexString() },
		"cloud environment: not removed by the manager yet; it will be tried again"
	);
}

/**
 * One pass: every due row, one at a time. The time is read for each row, not once: a manager that
 * hangs makes a pass outlast the leases and waits counted from its start.
 */
export async function runCloudRemovals(clock = () => new Date()): Promise<void> {
	if (!machinesDeployed()) return;
	for (;;) {
		const now = clock();
		const row = await claim(collections.cloudRemovals, FIELDS, {
			filter: { nextTryAt: { $lte: now } },
			ttlMs: LEASE_MS,
			now,
			set: { lastTriedAt: now },
			sort: { nextTryAt: 1 },
		});
		if (!row) return;
		if (await removeMachine(row._id, row.owner)) {
			await collections.cloudRemovals.deleteOne({ _id: row._id });
		} else {
			await collections.cloudRemovals.updateOne(
				{ _id: row._id },
				{ $set: { nextTryAt: new Date(clock().getTime() + retryAfter(row.attempts)) } }
			);
		}
	}
}

let stop: (() => void) | undefined;
let running = false;

/** A pass that is still waiting for the manager is not joined by another. */
async function pass(): Promise<void> {
	if (running) return;
	running = true;
	try {
		await runCloudRemovals();
	} finally {
		running = false;
	}
}

export function startCloudRemovals(): void {
	stop ??= every(PASS_MS, pass, "[cloud] removal pass failed");
}
