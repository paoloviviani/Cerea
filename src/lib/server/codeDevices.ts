import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { codeAgentsAllowedFor, codeAgentsEnabled } from "#lib/server/codeEnabled.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { isMachineOnline } from "#lib/server/code/machines.ts";
import { machineIssuer } from "#lib/server/code/machineAuth.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { refuse } from "#lib/server/code/panel/refusal.ts";
import {
	upgradeRunView,
	type GalopinUpgradeCapability,
	type UpgradeRun,
} from "#lib/galopinUpgrade.ts";
import { machineMode } from "#lib/types/machineProtocol.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

/**
 * `enrolledIssuer`/`revokedAt`/`revokedReason` (ADR 0093 §4.7, §12) land on
 * `CodeDevice` once `auth/c-gateway-identity` merges; this branch starts from
 * `origin/main`, which doesn't have them yet. Read defensively through this
 * intersection rather than widening `CodeDevice` itself here, so the two
 * branches' changes to that type merge cleanly instead of colliding.
 */
type DeviceIdentityFields = { enrolledIssuer?: string; revokedAt?: Date };

/**
 * The pairing broker's shared half: every `/code` endpoint serves one signed-in
 * person only, and only while the deployment flag is on.
 *
 * A device row is owned by exactly `userId` — there is no anonymous-session
 * ownership anymore (C6): a machine link authenticates with a real OIDC
 * bearer mapped to a Cerea user before a row is even created, so there is
 * nothing here for a bare cookie session to own. Every read and write is
 * scoped to `locals.user._id`.
 */

export async function requireCodeAgents(locals: App.Locals): Promise<void> {
	requireAuth(locals);
	if (!locals.user) {
		error(401, "Login required");
	}
	if (!codeAgentsEnabled()) {
		refuse(404, "not_found", "Coding agents are not turned on here.");
	}
	// ADR 0096: the person's own answer, cached with the session's /v1/me —
	// no gateway call per request. A 404 like the switch-off above, so the
	// panel reads as hidden rather than as a refusal to argue with.
	if (!(await codeAgentsAllowedFor(locals))) {
		refuse(404, "not_found", "Coding agents are not available for your account.");
	}
}

export interface CodeDeviceView {
	id: string;
	/** The machine id galopin enrolled with (its `machine-id` file): how the desktop app finds its own computer. */
	machineId: string;
	name: string;
	status: CodeDevice["status"];
	backends: CodeDevice["backends"];
	machine?: CodeDevice["machine"];
	/** galopin's own version, as its last hello said (undefined until it has sent one). */
	agentVersion?: string;
	/** galopin runs in a container: upgraded by pulling the image, not by the installer. */
	agentContainer?: boolean;
	/** What this galopin said it can do about upgrading itself (`hello.agent.upgrade`). */
	agentUpgrade?: GalopinUpgradeCapability;
	/** How galopin is kept running there (`hello.agent.runMode`): service, terminal, mac_app, docker.
	 * REMOVE AFTER v0.69.0: `mac_app` is the retired Cerea connector app on macOS (ADR 0124), kept for old installs only. */
	agentRunMode?: string;
	/** The upgrade started from Cerea, as shown now (a run past its timeout reads failed). */
	upgrade?: UpgradeRun;
	policy: CodeDevice["policy"];
	credentialState: CodeDevice["credentialState"];
	online: boolean;
	createdAt: Date;
	lastSeenAt?: Date;
	pairedAt?: Date;
	/**
	 * Set when this device needs a fresh `galopin enroll` (ADR 0093 §12):
	 * `"issuer_changed"` when its `enrolledIssuer` no longer matches this
	 * deployment's configured issuer (still `paired`, not yet revoked —
	 * a heads-up before its next token renewal fails), `"revoked"` when the
	 * gateway already refused it (`revokedAt` set). A manual reject/revoke by
	 * the owner carries neither and stays excluded from this list, as before.
	 */
	reenroll?: "issuer_changed" | "revoked";
	/** The owner's "Never auto review requests" (ADR 0107). */
	neverReview?: boolean;
	/** Set when this computer is one of the user's cloud environments (ADR 0130): its id there. */
	cloudEnvironmentId?: string;
}

export function deviceView(device: CodeDevice, online: boolean): CodeDeviceView {
	const identity = device as CodeDevice & DeviceIdentityFields;
	const reenroll: CodeDeviceView["reenroll"] = identity.revokedAt
		? "revoked"
		: identity.enrolledIssuer && identity.enrolledIssuer !== configuredMachineIssuer()
			? "issuer_changed"
			: undefined;
	const upgrade = upgradeRunView(device.upgradeRun, new Date(), device.agentVersion);
	return {
		id: device._id.toString(),
		machineId: device.machineId,
		name: device.name,
		status: device.status,
		backends: device.backends,
		...(device.machine ? { machine: device.machine } : {}),
		...(device.agentVersion ? { agentVersion: device.agentVersion } : {}),
		...(device.agentContainer ? { agentContainer: true } : {}),
		...(device.agentUpgrade ? { agentUpgrade: device.agentUpgrade } : {}),
		...(device.agentRunMode ? { agentRunMode: device.agentRunMode } : {}),
		...(upgrade ? { upgrade } : {}),
		policy: device.policy,
		credentialState: device.credentialState,
		online,
		createdAt: device.createdAt,
		...(device.lastSeenAt ? { lastSeenAt: device.lastSeenAt } : {}),
		...(device.pairedAt ? { pairedAt: device.pairedAt } : {}),
		...(reenroll ? { reenroll } : {}),
		...(device.neverReview ? { neverReview: true } : {}),
		...(device.cloudEnvironmentId
			? { cloudEnvironmentId: device.cloudEnvironmentId.toString() }
			: {}),
	};
}

/** `machineIssuer()` throws when no issuer is configured at all (neither
 * `CODE_MACHINE_ISSUER` nor `OPENID_PROVIDER_URL`) — a deployment state the
 * device list must still render in, just with no issuer drift to report. */
function configuredMachineIssuer(): string | null {
	try {
		return machineIssuer();
	} catch {
		return null;
	}
}

export async function listDevices(locals: App.Locals): Promise<CodeDeviceView[]> {
	if (!locals.user) error(401, "Login required");
	// A plain manual reject/revoke (no `revokedAt`) is a tombstone kept only
	// so `onHello` can refuse the same `machineId` reconnecting (queried
	// there directly, not through this list) — it must never resurface here.
	// A *gateway*-revoked row (`revokedAt` set, §4.7/§12) is different: the
	// person needs to see it, so they know to re-enroll.
	const devices = await collections.codeDevices
		.find({
			userId: await ownerFilterValue(locals.user._id),
			$or: [{ status: { $ne: "revoked" } }, { revokedAt: { $exists: true } }],
			// A connectors machine (ADR 0102) runs no coding agent: it belongs to the Local
			// connectors tab and never appears in the Agents panel.
			"machine.mode": { $ne: "connectors" },
		})
		.sort({ updatedAt: -1 })
		.toArray();
	return devices.map((device) => deviceView(device, isMachineOnline(device._id.toString())));
}

/**
 * One of the caller's own device rows, regardless of status — used by the
 * confirm/reject actions, which only make sense on a row that isn't paired
 * yet. A device id that is not the caller's is a 404, not a 403: ids stay
 * unguessable, and a mismatched owner must be indistinguishable from a
 * nonexistent device.
 */
export async function getOwnedDevice(
	locals: App.Locals,
	deviceId: string | null | undefined
): Promise<CodeDevice> {
	if (!locals.user) error(401, "Login required");
	if (!deviceId) error(400, "A paired device is required: pass ?device=.");
	// To an app an id that cannot be one is a computer that does not exist.
	const unknown = { detail: "No such computer." };
	let objectId: ObjectId;
	try {
		objectId = new ObjectId(deviceId);
	} catch {
		refuse(400, "not_found", "Not a valid device id.", unknown);
	}
	const device = await collections.codeDevices.findOne({
		_id: objectId,
		userId: await ownerFilterValue(locals.user._id),
	});
	if (!device) refuse(404, "not_found", "No such paired device.", unknown);
	return device;
}

/** One of the caller's own *paired* devices, for routing machine traffic. */
export async function getPairedDevice(
	locals: App.Locals,
	deviceId: string | null | undefined
): Promise<CodeDevice> {
	const device = await getOwnedDevice(locals, deviceId);
	if (device.status !== "paired") {
		const old = "That device is not paired yet.";
		if (device.status === "revoked") {
			// A removed computer is gone to an app; one the gateway revoked waits to be enrolled again.
			if ((device as CodeDevice & DeviceIdentityFields).revokedAt) {
				refuse(409, "conflict", old, { detail: "That computer must be enrolled again first." });
			}
			refuse(409, "not_found", old, { detail: "No such computer." });
		}
		refuse(409, "computer_not_confirmed", old, { detail: "That computer is not confirmed yet." });
	}
	// Nothing of the Agents panel's reaches a connectors machine: it answers every non-mcp op
	// `unsupported` (PROTOCOL.md §10.2), so the panel does not poll it at all.
	if (machineMode(device.machine) === "connectors") noAgentDevice();
	return device;
}

/** A connectors machine, to whatever asks for one that runs agents. */
function noAgentDevice(): never {
	refuse(404, "not_found", "No such paired device.", { detail: "No such computer." });
}

/** One of the caller's own devices that can run coding agents: a connectors machine is a 404 (as in `getPairedDevice`), paired or not. */
export async function getAgentDevice(
	locals: App.Locals,
	deviceId: string | null | undefined
): Promise<CodeDevice> {
	const device = await getOwnedDevice(locals, deviceId);
	if (machineMode(device.machine) === "connectors") noAgentDevice();
	return device;
}
