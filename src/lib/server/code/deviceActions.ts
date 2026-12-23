/**
 * What the user does to one of their own computers besides removing it (`removeDevice.ts`) and
 * switching agents (`agentUse.ts`): confirm it, keep the reviewer away from it, upgrade galopin.
 * Shared by the web's routes and `/api/v3/computers`; each keeps its own gate and words its own
 * refusals. The caller has already read the row as the user's own.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { ringComputers } from "#lib/server/bus/channels.ts";
import { MachineLink, isMachineOnline, notifyDevicePaired } from "#lib/server/code/machines.ts";
import { AGENT_DEVICE_FILTER } from "#lib/server/code/deviceMode.ts";
import { servedGalopinVersion } from "#lib/server/galopinDist.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { UPGRADE_TIMEOUT_MS, galopinNeedsUpgrade, type UpgradeRun } from "#lib/galopinUpgrade.ts";
import { GALOPIN_LAST_CHANGED } from "#lib/utils/appVersion.ts";
import { machineMode, OpError } from "#lib/types/machineProtocol.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";

/**
 * The user's Confirm of a waiting computer, the second factor a phished device-code approval alone
 * never reaches. False when it is not waiting (any more). The caller checks how fresh the sign-in is.
 */
export async function confirmPendingDevice(device: CodeDevice): Promise<boolean> {
	if (device.status !== "pending") return false;
	const now = new Date();
	// Pinned to the mode that was read, so the live link is flipped only if it is of that mode: a
	// row a hello just changed to the other kind of machine is not paired by this click.
	const mode = machineMode(device.machine);
	const confirmed = await collections.codeDevices.updateOne(
		{
			_id: device._id,
			status: "pending",
			...(mode === "connectors" ? { "machine.mode": "connectors" } : AGENT_DEVICE_FILTER),
		},
		{ $set: { status: "paired", pairedAt: now, pairedVia: "approve", updatedAt: now } }
	);
	if (confirmed.modifiedCount !== 1) return false;
	notifyDevicePaired(device._id.toString(), mode);
	ringComputers(device.userId);
	return true;
}

/** ADR 0107: the owner keeps this machine's asks away from the reviewer. False when it is gone. */
export async function setDeviceNeverReview(
	userId: ObjectId,
	deviceId: ObjectId,
	value: boolean
): Promise<boolean> {
	const { matchedCount } = await collections.codeDevices.updateOne(
		{ _id: deviceId, userId: await ownerFilterValue(userId) },
		{ $set: { neverReview: value, updatedAt: new Date() } }
	);
	if (matchedCount === 0) return false;
	ringComputers(userId);
	return true;
}

export type UpgradeRefusal =
	| "not_paired"
	| "offline"
	| "not_in_place"
	| "current"
	| "running"
	/** galopin said no; `unavailable` and `failed` are its other errors. */
	| "refused"
	| "unavailable"
	| "failed";

export type UpgradeResult =
	| { ok: true; upgrade: UpgradeRun; unconfirmed?: true }
	| { ok: false; reason: UpgradeRefusal; message: string };

const refused = (reason: UpgradeRefusal, message: string): UpgradeResult => ({
	ok: false,
	reason,
	message,
});

/** Start an upgrade of the owner's computer. Refuses a computer that is offline, did not report
 * `agent.upgrade.inPlace: true`, is current already, or is mid-upgrade; records the start so
 * the panel can show it, and takes the record back when galopin refuses before detaching. */
export async function startDeviceUpgrade(
	device: CodeDevice,
	userId: ObjectId
): Promise<UpgradeResult> {
	const deviceId = device._id.toString();
	if (device.status !== "paired") {
		return refused("not_paired", "That computer is not confirmed yet.");
	}
	if (!isMachineOnline(deviceId)) return refused("offline", "That computer is offline.");
	if (!device.agentUpgrade?.inPlace) {
		return refused(
			"not_in_place",
			"This computer cannot be upgraded from here. Use the upgrade command instead."
		);
	}
	if (!galopinNeedsUpgrade(device.agentVersion, GALOPIN_LAST_CHANGED)) {
		return refused("current", "This computer is already up to date.");
	}
	const now = new Date();
	const run: UpgradeRun = {
		startedAt: now,
		fromVersion: device.agentVersion ?? "",
		targetVersion: await servedGalopinVersion(),
		state: "running",
	};
	// One start at a time: the filter fails when a run is still going and not yet timed out.
	const claimed = await collections.codeDevices.updateOne(
		{
			_id: device._id,
			userId: await ownerFilterValue(userId),
			$or: [
				{ upgradeRun: { $exists: false } },
				{ "upgradeRun.state": { $ne: "running" } },
				{ "upgradeRun.startedAt": { $lte: new Date(now.getTime() - UPGRADE_TIMEOUT_MS) } },
			],
		},
		{ $set: { upgradeRun: run, updatedAt: now } }
	);
	if (claimed.matchedCount === 0) {
		return refused("running", "An upgrade is already running on that computer.");
	}
	ringComputers(userId);
	try {
		await new MachineLink(deviceId).machineUpgrade();
	} catch (err) {
		// The link closing or timing out leaves it unknown whether galopin started: the run stays
		// "running" and the next hello (or the timeout) decides.
		if (err instanceof OpError && err.details?.linkLost === true) {
			return { ok: true, upgrade: run, unconfirmed: true };
		}
		const restore = device.upgradeRun
			? { $set: { upgradeRun: device.upgradeRun } }
			: { $unset: { upgradeRun: "" as const } };
		await collections.codeDevices.updateOne({ _id: device._id }, restore);
		ringComputers(userId);
		if (err instanceof OpError) {
			if (err.code === "forbidden" || err.code === "unsupported" || err.code === "invalid") {
				return refused("refused", err.message);
			}
			return refused(err.code === "unavailable" ? "unavailable" : "failed", err.message);
		}
		throw err;
	}
	return { ok: true, upgrade: run };
}
