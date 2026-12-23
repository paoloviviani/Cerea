/**
 * "Use for agents", apart from connectors, on one of the user's own computers. Off, the computer
 * stays paired as a connectors-only one, so its connectors keep working; on again, it is the
 * coding-agent computer it was. Removing it altogether is `removeDevice.ts`.
 *
 * The switch is `agentsOffAt` on the row, together with the stored `machine.mode`, which is what
 * every agent path reads (`deviceMode.ts`); `onHello` keeps both, whatever the computer says.
 *
 * Switching off stops nothing itself: as long as it is off, the computer's agent work is stopped at
 * each connection and every minute after (`machines.ts`), so an offline computer stops when it next
 * connects, a failed stop is tried again, and work that starts by itself later is stopped too.
 *
 * Ownership and every other check are here; the caller keeps the HTTP gate (who may use coding
 * agents, and how fresh the sign-in must be).
 */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { dropForAgentUseSwitch } from "#lib/server/code/machines.ts";
import { isConnectorsDevice } from "#lib/server/code/deviceMode.ts";
import {
	AGENTS_OFF_SCHEDULE_REASON,
	disableSchedulesForDevice,
} from "#lib/server/code/scheduleAgentExecutor.ts";
import { localConnectorsAccessFor, localConnectorsEnabled } from "#lib/server/codeEnabled.ts";
import { resetLocalListCache } from "#lib/server/mcp/local.ts";
import { revokeDeviceTickets } from "#lib/server/transfer/tickets.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { logger } from "#lib/server/logger.ts";

export type AgentUseRefusal =
	| "not_found"
	| "not_paired"
	| "cloud_environment"
	| "browser"
	| "connectors_only"
	| "local_connectors_unavailable"
	| "not_switched_off";

export type AgentUseResult = { ok: true } | { ok: false; reason: AgentUseRefusal };

const refused = (reason: AgentUseRefusal): AgentUseResult => ({ ok: false, reason });

/** `caller` is who asks: the sign-in that says whether the user may use connectors. */
export async function setAgentUse(
	userId: ObjectId,
	deviceId: string,
	on: boolean,
	caller: Pick<App.Locals, "sessionId" | "token">
): Promise<AgentUseResult> {
	if (!ObjectId.isValid(deviceId)) return refused("not_found");
	const owned = { _id: new ObjectId(deviceId), userId: await ownerFilterValue(userId) };
	const device = await collections.codeDevices.findOne(owned);
	if (!device || device.status === "revoked") return refused("not_found");
	if (device.cloudEnvironmentId) return refused("cloud_environment");
	if (device.machine?.capabilities?.browserPipe === true) return refused("browser");
	if (device.status !== "paired") return refused("not_paired");

	if (on) {
		if (!device.agentsOffAt) return refused("not_switched_off");
		const switched = await collections.codeDevices.updateOne(
			{ ...owned, status: "paired", agentsOffAt: { $exists: true } },
			{
				$set: { "machine.mode": "agent", updatedAt: new Date() },
				$unset: { agentsOffAt: "" },
			}
		);
		if (switched.matchedCount === 0) return refused("not_switched_off");
		resetLocalListCache(deviceId);
		dropForAgentUseSwitch(deviceId);
		return { ok: true };
	}

	// Off already: nothing to do again.
	if (device.agentsOffAt) return { ok: true };
	if (isConnectorsDevice(device)) return refused("connectors_only");
	if (!localConnectorsEnabled() || (await localConnectorsAccessFor(caller)) !== "ok") {
		return refused("local_connectors_unavailable");
	}

	const now = new Date();
	const switched = await collections.codeDevices.updateOne(
		{ ...owned, status: "paired", "machine.mode": { $ne: "connectors" } },
		{
			$set: {
				agentsOffAt: now,
				updatedAt: now,
				...(device.machine
					? { "machine.mode": "connectors" }
					: { machine: { mode: "connectors", capabilities: {} } }),
			},
		}
	);
	// Changed meanwhile (removed, or switched by another click).
	if (switched.matchedCount === 0) return refused("not_found");
	resetLocalListCache(deviceId);
	dropForAgentUseSwitch(deviceId);
	// Behind the response, as on removal. The sessions' files and attachments stay: the switch can
	// be turned back.
	void revokeDeviceTickets(deviceId).catch((err) =>
		logger.error({ err, deviceId }, "failed to revoke a computer's transfer tickets")
	);
	void disableSchedulesForDevice(userId, deviceId, AGENTS_OFF_SCHEDULE_REASON).catch((err) =>
		logger.error({ err, deviceId }, "failed to switch off a computer's agent schedules")
	);
	return { ok: true };
}
