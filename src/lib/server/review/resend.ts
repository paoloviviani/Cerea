/**
 * When a user saves their Auto rows (Resources -> Agents), the new per-class map reaches their
 * sessions that are on Auto right now, on the machines that are connected, so the new rows take
 * effect without re-selecting Auto. An offline machine's sessions keep the old map until Auto is
 * next applied to them (the map is the session's, held by galopin).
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

/** Returns how many sessions were updated. Never throws: the save has already happened. */
export async function resendAutoMap(
	userId: ObjectId,
	deps: ResendDeps = realDeps
): Promise<number> {
	let updated = 0;
	try {
		const map = await autoClassesFor(userId);
		for (const deviceId of await deps.devices(userId)) {
			if (!deps.online(deviceId)) continue;
			// "rules" (Secret rules) only reaches a galopin that reads it (autoClassesForMachine).
			const deviceMap = autoClassesForMachine(deviceId, map) ?? map;
			const wanted = JSON.stringify(deviceMap);
			try {
				const link = deps.link(deviceId);
				const { sessions } = await link.sessionList();
				for (const s of sessions) {
					// Roots only (a subagent follows its root); only sessions on Auto now.
					if (s.parentId || s.permissionMode !== "ask" || !s.autoClasses) continue;
					if (JSON.stringify(s.autoClasses) === wanted) continue;
					await link.sessionSetPermissionMode({
						sessionId: s.id,
						mode: "ask",
						autoClasses: deviceMap,
					});
					updated += 1;
				}
			} catch (err) {
				logger.warn(
					{ err: String(err), deviceId },
					"review: could not refresh Auto rows on a machine"
				);
			}
		}
	} catch (err) {
		logger.warn({ err: String(err) }, "review: could not refresh Auto rows");
	}
	return updated;
}
