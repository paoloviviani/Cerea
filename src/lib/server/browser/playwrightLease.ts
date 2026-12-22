/**
 * One browser per computer, for the Playwright engine (ADR 0144 §7, ADR 0116's lease).
 *
 * `browse` holds a lease on the computer's device row for the whole of its task. With Playwright the
 * chat model drives the browser itself, so the unit is the run that uses it: a chat turn, or a
 * background task (ADR 0143). A run takes the lease at its first call to `cerea-playwright` on a
 * computer and gives it back when the run ends (`releaseAll`); the lease is the same field the loop
 * uses (`browserLease`, `lease.ts`), renewed while held and expiring on its own if the holder dies.
 * A second run that wants the same computer's browser gets a tool error it can read and retry.
 *
 * Calls inside one run share the run's scope, so a delegate a turn starts is not "another task".
 * A background task that outlives its turn makes its own scope.
 */

import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { parseLocalServerUrl } from "#lib/server/mcp/localUrl.ts";
import { mongoLeaseStore, type Lease, type LeaseStore } from "./lease";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

export interface BrowserLeaseScope {
	/**
	 * Makes sure this run holds the lease on the computer the server url names. Resolves to
	 * `undefined` when it does, else to the sentence the model reads (a refusal, never a throw).
	 */
	ensure(serverUrl: string): Promise<string | undefined>;
	/**
	 * What the user chose to "Allow again in this task" (`siteScope.ts`, `taskKey`): the run's own,
	 * in memory only, gone when the run ends.
	 */
	readonly grants: Set<string>;
	/** Gives back every lease the run holds, and refuses any later `ensure`. */
	releaseAll(): Promise<void>;
}

export function busyMessage(computer: string): string {
	return `The browser on ${computer} is busy with another task; try again when it finishes.`;
}

export interface LeaseScopeOptions {
	store?: LeaseStore;
	/** The computer's name for the sentence; defaults to a read of the device row. */
	nameOf?: (deviceId: string, userId: string) => Promise<string | undefined>;
}

async function deviceName(deviceId: string, userId: string): Promise<string | undefined> {
	try {
		const row = await collections.codeDevices.findOne(
			{ _id: new ObjectId(deviceId), userId: await ownerFilterValue(new ObjectId(userId)) },
			{ projection: { name: 1 } }
		);
		return row?.name;
	} catch {
		return undefined;
	}
}

export function createBrowserLeaseScope(options: LeaseScopeOptions = {}): BrowserLeaseScope {
	const store = options.store ?? mongoLeaseStore;
	const nameOf = options.nameOf ?? deviceName;
	const holder = `pw:${randomUUID()}`;
	const held = new Map<string, Lease>();
	const pending = new Map<string, Promise<string | undefined>>();
	let closed = false;

	async function take(deviceId: string, userId: string): Promise<string | undefined> {
		const current = held.get(deviceId);
		if (current) {
			if (await current.check()) return undefined;
			// Lost (the row expired or was taken): start again from a clean slate.
			await current.release().catch(() => undefined);
			held.delete(deviceId);
		}
		let lease: Lease | null;
		try {
			lease = await store.acquire(deviceId, new ObjectId(userId), holder);
		} catch (err) {
			logger.warn({ err: String(err) }, "playwright_lease_failed");
			return "Cerea could not check whether the browser is free, so the call was not run. Try again.";
		}
		if (!lease) return busyMessage((await nameOf(deviceId, userId)) ?? "this computer");
		if (closed) {
			await lease.release().catch(() => undefined);
			return "This task has ended, so it cannot use the browser any more.";
		}
		held.set(deviceId, lease);
		return undefined;
	}

	const grants = new Set<string>();

	return {
		grants,
		async ensure(serverUrl) {
			if (closed) return "This task has ended, so it cannot use the browser any more.";
			const ref = parseLocalServerUrl(serverUrl);
			// Not a computer's server (a test or a direct one): there is no device row to lease.
			if (!ref) return undefined;
			// Calls of one run may overlap (a turn's parallel calls): they share one attempt.
			const running = pending.get(ref.deviceId);
			if (running) return running;
			const attempt = take(ref.deviceId, ref.userId).finally(() => pending.delete(ref.deviceId));
			pending.set(ref.deviceId, attempt);
			return attempt;
		},
		async releaseAll() {
			closed = true;
			grants.clear();
			const leases = [...held.values()];
			held.clear();
			await Promise.all(leases.map((l) => l.release().catch(() => undefined)));
		},
	};
}
