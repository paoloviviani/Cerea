/**
 * When a user saves their Auto rows (Resources -> Agents), the new per-class map reaches their
 * sessions that are on Auto right now, on the machines that are connected, so the new rows take
 * effect without re-selecting Auto. An offline machine's sessions keep the old map until Auto is
 * next applied to them (the map is the session's, held by galopin).
 *
 * Computers are visited side by side, so one that does not answer delays no other. On one computer
 * only one visit of a user's runs at a time, with at most one more waiting that every later save
 * shares: it starts after the running one has ended, so an older map never arrives after a newer.
 */
import { AGENT_DEVICE_FILTER } from "#lib/server/code/deviceMode.ts";
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { autoClassesFor } from "#lib/server/agentReview.ts";
import { autoClassesForMachine, isMachineOnline, MachineLink } from "#lib/server/code/machines.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

export interface ResendDeps {
	devices: (userId: ObjectId) => Promise<string[]>;
	online: (deviceId: string) => boolean;
	link: (deviceId: string) => Pick<MachineLink, "sessionList" | "sessionSetPermissionMode">;
}

const realDeps: ResendDeps = {
	devices: async (userId) =>
		(
			await collections.codeDevices
				.find({ userId: await ownerFilterValue(userId), status: "paired", ...AGENT_DEVICE_FILTER })
				.toArray()
		).map((d) => String(d._id)),
	online: isMachineOnline,
	link: (id) => new MachineLink(id),
};

interface Visits {
	/** The visit to start after. */
	last: Promise<number>;
	/** The one not started yet. */
	waiting: Promise<number> | null;
}
const visits = new Map<string, Visits>();

/** `run` after the visit under `key` that is running; callers until it starts share it. */
function coalesced(key: string, run: () => Promise<number>): Promise<number> {
	const slot = visits.get(key) ?? { last: Promise.resolve(0), waiting: null };
	if (slot.waiting) return slot.waiting;
	visits.set(key, slot);
	const next = slot.last.then(() => {
		slot.waiting = null;
		return run();
	});
	slot.last = slot.waiting = next;
	void next.then(() => {
		if (slot.last === next) visits.delete(key);
	});
	return next;
}

/** One computer's sessions on Auto. Never throws. */
async function visit(userId: ObjectId, deviceId: string, deps: ResendDeps): Promise<number> {
	let updated = 0;
	try {
		if (!deps.online(deviceId)) return 0;
		const link = deps.link(deviceId);
		const { sessions } = await link.sessionList();
		for (const s of sessions) {
			// Roots only (a subagent follows its root); only sessions on Auto now.
			if (s.parentId || s.permissionMode !== "ask" || !s.autoClasses) continue;
			// Read for each session: the user may have saved again since the visit began.
			const map = await autoClassesFor(userId);
			// "rules" (Secret rules) only reaches a galopin that reads it (autoClassesForMachine).
			const deviceMap = autoClassesForMachine(deviceId, map) ?? map;
			if (JSON.stringify(s.autoClasses) === JSON.stringify(deviceMap)) continue;
			await link.sessionSetPermissionMode({
				sessionId: s.id,
				mode: "ask",
				autoClasses: deviceMap,
			});
			updated += 1;
		}
	} catch (err) {
		logger.warn({ err: String(err), deviceId }, "review: could not refresh Auto rows on a machine");
	}
	return updated;
}

/** Returns how many sessions were updated. Never throws: the save has already happened. */
export async function resendAutoMap(
	userId: ObjectId,
	deps: ResendDeps = realDeps
): Promise<number> {
	try {
		const counts = await Promise.all(
			(await deps.devices(userId)).map((deviceId) =>
				coalesced(`${userId.toHexString()}:${deviceId}`, () => visit(userId, deviceId, deps))
			)
		);
		return counts.reduce((sum, n) => sum + n, 0);
	} catch (err) {
		logger.warn({ err: String(err) }, "review: could not refresh Auto rows");
		return 0;
	}
}
