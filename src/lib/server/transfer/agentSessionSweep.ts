/**
 * The sweep of agent artifacts whose session is gone from its machine (ADR 0150 item 3).
 *
 * A session deleted or archived through Cerea is handled where it is deleted (galopin's archive is
 * its delete: the session is gone from the computer either way). A session that disappears some
 * other way (removed on the computer, from another browser, by the agent) is found here: the
 * copies of a session are deleted when the machine, while it is online, lists its sessions without
 * that one, the listing was complete, and the session stays missing for `MISSING_DAYS` days.
 * The sweep covers every session that holds copies (the registry's scopes), and also deletes the
 * copies of a machine whose row is gone or revoked (what `onDeviceRemoved` missed).
 *
 * Two things keep it from deleting what a user still has:
 * - a machine that is offline, or whose listing says it is not complete, changes nothing (neither
 *   starts nor advances a clock). Where the listing says which engines it lacks (`unlisted`), that
 *   holds only for their sessions, and for those whose agent was never seen;
 * - after the days have passed, the machine is asked for the session itself: only a `not_found`
 *   deletes. A session the listing leaves out but the machine still knows (one cut off a long
 *   listing) starts over.
 */
import { ObjectId } from "mongodb";

import { ownerKey } from "#lib/server/blobs/contentAddressed.ts";
import { deviceOwnerKeys, userIdOfOwner } from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import type { Session } from "#lib/types/machineProtocol.ts";
import { isSessionAlreadyGone, listingMayLack } from "#lib/server/code/sessionRemoval.ts";
import {
	clearScopeMissing,
	deleteDeviceScopes,
	deleteScope,
	listAgentScopes,
	markScopeMissing,
	pruneScopeMissing,
	setScopeAgent,
} from "./fileRegistry";

export const MISSING_DAYS = 7;
const MISSING_MS = MISSING_DAYS * 24 * 60 * 60 * 1000;

/** True while the machine's row exists and is not revoked; the sweep deletes the copies of any other. */
export async function deviceIsUsable(userId: OwnerKey, deviceId: string): Promise<boolean> {
	if (!ObjectId.isValid(deviceId)) return false;
	// `codeDevices` writes are not retyped: a machine's row stays keyed by `users._id`, while the
	// registry row may carry the person key. Look under every key of the owner and the user id
	// behind it. An owner no user has (a key this deployment cannot resolve) is not proof that the
	// machine is gone: keep the copies, so a person key never makes the sweep delete a live user's.
	if (typeof userId === "string" && !(await userIdOfOwner(userId))) return true;
	const row = await collections.codeDevices.findOne(
		{ _id: new ObjectId(deviceId), userId: { $in: await deviceOwnerKeys(userId) } as never },
		{ projection: { status: 1 } }
	);
	return row !== null && row.status !== "revoked";
}

/** What the sweep asks of a machine. */
export interface SweepLink {
	sessionList(): Promise<{
		sessions: (Pick<Session, "id"> & { backend?: string })[];
		complete?: boolean | null;
		unlisted?: string[];
	}>;
	sessionGet(args: { sessionId: string }): Promise<unknown>;
}

export interface SweepWorld {
	isOnline(deviceId: string): boolean;
	/** False when the machine's row is gone or revoked: its copies are deleted, whatever the sessions. */
	deviceExists(userId: OwnerKey, deviceId: string): Promise<boolean>;
	link(deviceId: string): SweepLink;
}

export interface SweepResult {
	/** Scopes deleted. */
	deleted: number;
	/** Machines found removed or revoked, whose copies were deleted. */
	devicesRemoved: number;
	/** Scopes newly found missing. */
	marked: number;
	/** Devices skipped (offline, listing failed or not complete with no word on whose). */
	skipped: number;
}

export async function sweepAgentSessions(
	world: SweepWorld,
	now = new Date()
): Promise<SweepResult> {
	const result: SweepResult = { deleted: 0, devicesRemoved: 0, marked: 0, skipped: 0 };
	const byDevice = new Map<string, Awaited<ReturnType<typeof listAgentScopes>>>();
	const scopes = await listAgentScopes();
	await pruneScopeMissing(scopes);
	for (const row of scopes) {
		const key = `${ownerKey(row.userId)}:${row.deviceId}`;
		byDevice.set(key, [...(byDevice.get(key) ?? []), row]);
	}
	for (const rows of byDevice.values()) {
		const { userId, deviceId } = rows[0];
		if (!(await world.deviceExists(userId, deviceId))) {
			await deleteDeviceScopes(userId, deviceId);
			result.devicesRemoved++;
			continue;
		}
		if (!world.isOnline(deviceId)) {
			result.skipped++;
			continue;
		}
		const link = world.link(deviceId);
		let listing: Awaited<ReturnType<SweepLink["sessionList"]>>;
		let listed: Map<string, string | undefined>;
		try {
			listing = await link.sessionList();
			// `complete: false` is the machine saying the listing was cut (a page limit): a session
			// missing from it is not known to be gone. Absent means no cut is reported.
			if (listing.complete === false && !listing.unlisted?.length) {
				result.skipped++;
				continue;
			}
			listed = new Map(listing.sessions.map((s) => [s.id, s.backend]));
		} catch {
			result.skipped++;
			continue;
		}
		for (const row of rows) {
			const scope = {
				kind: "agentSession" as const,
				deviceId: row.deviceId,
				sessionId: row.sessionId,
			};
			if (listed.has(row.sessionId)) {
				const backend = listed.get(row.sessionId);
				if (backend && backend !== row.backend) await setScopeAgent(row.userId, scope, backend);
				if (row.missingSince) await clearScopeMissing(row.userId, scope);
				continue;
			}
			if (listingMayLack(listing, row.backend)) continue;
			if (!row.missingSince) {
				await markScopeMissing(row.userId, scope, now);
				result.marked++;
				continue;
			}
			if (now.getTime() - row.missingSince.getTime() < MISSING_MS) continue;
			try {
				await link.sessionGet({ sessionId: row.sessionId });
				// The machine still has it: not gone.
				await clearScopeMissing(row.userId, scope);
			} catch (err) {
				if (err instanceof OpError && isSessionAlreadyGone(err)) {
					await deleteScope(row.userId, scope);
					result.deleted++;
				} else {
					logger.warn({ err, deviceId }, "agent_session_sweep_check_failed");
				}
			}
		}
	}
	return result;
}
