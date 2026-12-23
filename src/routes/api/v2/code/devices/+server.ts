/**
 * Paired machines: what this person has paired, confirming a pending one,
 * and revoking (or rejecting) one.
 *
 * Listing never touches the machine — with none connected this answers an
 * empty (or all-offline) list, not an error. Confirm is the fresh human
 * approval review C2 calls for: a machine connecting with a valid bearer
 * only reaches `pending` (`machines.ts`'s `onHello`); nothing is forwarded
 * to it until this endpoint flips the row to `paired` and pushes the
 * `status` frame down its live socket. Revoke — the same action serves
 * "reject a pending machine" — is a tombstone, not a delete (spec §4): the
 * row's `status` becomes `revoked` so a re-connect with the same
 * `machineId` is refused at `onHello`, and the live socket (if any) is
 * closed 4403.
 * The removal itself (`code/removeDevice.ts`) is shared with Resources > Connectors.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { MachineLink, isMachineOnline, notifyDevicePaired } from "#lib/server/code/machines.ts";
import { machineMode, OpError } from "#lib/types/machineProtocol.ts";
import { AGENT_DEVICE_FILTER } from "#lib/server/code/deviceMode.ts";
import { GALOPIN_LAST_CHANGED } from "#lib/utils/appVersion.ts";
import { servedGalopinVersion } from "#lib/server/galopinDist.ts";
import { UPGRADE_TIMEOUT_MS, galopinNeedsUpgrade, type UpgradeRun } from "#lib/galopinUpgrade.ts";
import { getOwnedDevice, listDevices, requireCodeAgents } from "#lib/server/codeDevices.ts";
import { removeOwnedDevice } from "#lib/server/code/removeDevice.ts";
import { setAgentUse, type AgentUseRefusal } from "#lib/server/code/agentUse.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

export const GET: RequestHandler = async ({ locals }) => {
	await requireCodeAgents(locals);
	return superjsonResponse({ devices: await listDevices(locals) });
};

const AGENT_USE_REFUSALS: Record<AgentUseRefusal, string> = {
	not_found: "No such paired device.",
	not_paired: "That computer is not confirmed yet.",
	cloud_environment: "This is a cloud environment. It only runs coding agents.",
	browser: "That is a browser; it does not run coding agents.",
	connectors_only: "That computer only offers connectors, not coding agents.",
	local_connectors_unavailable:
		"Connectors are not available to you here, so there would be nothing left to use this computer for. Remove it instead.",
	not_switched_off: "Coding agents were not switched off for that computer.",
};

function requireJsonBody(request: Request): void {
	const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
	if (contentType !== "application/json") {
		error(400, "Expected Content-Type: application/json.");
	}
}

const patchSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("confirm") }),
	// ADR 0107: the owner keeps this machine's asks away from the reviewer.
	z.object({ action: z.literal("never-review"), value: z.boolean() }),
	// Coding agents off (the computer stays for its connectors) or on again (`code/agentUse.ts`).
	z.object({ action: z.literal("agent-use"), value: z.boolean() }),
	// C159: the Upgrade button. The owner asks galopin to upgrade itself in place.
	z.object({ action: z.literal("upgrade") }),
]);

/** Start an upgrade of the owner's computer. Refuses a computer that is offline, did not report
 * `agent.upgrade.inPlace: true`, is current already, or is mid-upgrade; records the start so
 * the panel can show it, and takes the record back when galopin refuses before detaching. */
async function startUpgrade(device: CodeDevice, userId: ObjectId): Promise<Response> {
	const deviceId = device._id.toString();
	if (device.status !== "paired") error(409, "That computer is not confirmed yet.");
	if (!isMachineOnline(deviceId)) error(409, "That computer is offline.");
	if (!device.agentUpgrade?.inPlace) {
		error(409, "This computer cannot be upgraded from here. Use the upgrade command instead.");
	}
	if (!galopinNeedsUpgrade(device.agentVersion, GALOPIN_LAST_CHANGED)) {
		error(409, "This computer is already up to date.");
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
	if (claimed.matchedCount === 0) error(409, "An upgrade is already running on that computer.");
	try {
		await new MachineLink(deviceId).machineUpgrade();
	} catch (err) {
		// The link closing or timing out leaves it unknown whether galopin started: the run stays
		// "running" and the next hello (or the timeout) decides.
		if (err instanceof OpError && err.details?.linkLost === true) {
			return json({ started: true, upgrade: run, unconfirmed: true });
		}
		const restore = device.upgradeRun
			? { $set: { upgradeRun: device.upgradeRun } }
			: { $unset: { upgradeRun: "" as const } };
		await collections.codeDevices.updateOne({ _id: device._id }, restore);
		if (err instanceof OpError) {
			if (err.code === "forbidden" || err.code === "unsupported" || err.code === "invalid") {
				error(409, err.message);
			}
			if (err.code === "unavailable") error(503, err.message);
			error(502, err.message);
		}
		throw err;
	}
	return json({ started: true, upgrade: run });
}

/** Confirm a pending machine: the browser's Confirm click, the second
 * factor a phished device-code approval alone never reaches (C2). */
export const PATCH: RequestHandler = async ({ locals, request, url }) => {
	await requireCodeAgents(locals);
	requireJsonBody(request);
	const id = z.string().min(1).safeParse(url.searchParams.get("id"));
	if (!id.success) error(400, "A device id is required.");
	const parsed = patchSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) {
		error(
			400,
			"Expected { action: 'confirm' }, { action: 'upgrade' }, { action: 'agent-use', value: boolean } or { action: 'never-review', value: boolean }."
		);
	}

	const userId = locals.user?._id;
	if (!userId) error(401, "Login required");
	if (parsed.data.action === "agent-use") {
		const result = await setAgentUse(userId, id.data, parsed.data.value, locals);
		if (!result.ok) {
			error(result.reason === "not_found" ? 404 : 409, AGENT_USE_REFUSALS[result.reason]);
		}
		return superjsonResponse({ agentUse: parsed.data.value });
	}
	const device = await getOwnedDevice(locals, id.data);
	if (parsed.data.action === "upgrade") return startUpgrade(device, userId);
	if (parsed.data.action === "never-review") {
		const { matchedCount } = await collections.codeDevices.updateOne(
			{ _id: device._id, userId: await ownerFilterValue(userId) },
			{ $set: { neverReview: parsed.data.value, updatedAt: new Date() } }
		);
		if (matchedCount === 0) error(404, "No such paired device.");
		return superjsonResponse({ neverReview: parsed.data.value });
	}
	if (device.status !== "pending") error(409, "That device is not awaiting confirmation.");

	const now = new Date();
	// Pinned to the mode that was read, so the live link is flipped only if it is of that mode.
	const mode = machineMode(device.machine);
	const confirmed = await collections.codeDevices.updateOne(
		{
			_id: device._id,
			status: "pending",
			...(mode === "connectors" ? { "machine.mode": "connectors" } : AGENT_DEVICE_FILTER),
		},
		{ $set: { status: "paired", pairedAt: now, pairedVia: "approve", updatedAt: now } }
	);
	if (confirmed.modifiedCount !== 1) error(409, "That device is not awaiting confirmation.");
	notifyDevicePaired(device._id.toString(), mode);
	return json({ confirmed: true });
};

export const DELETE: RequestHandler = async ({ locals, url }) => {
	await requireCodeAgents(locals);
	const id = z.string().min(1).safeParse(url.searchParams.get("id"));
	if (!id.success) error(400, "A device id is required.");

	let objectId: ObjectId;
	try {
		objectId = new ObjectId(id.data);
	} catch {
		error(400, "Not a valid device id.");
	}

	// Scoped to the caller's rows: revoking somebody else's id is a 404
	// rather than a refusal, so ids stay unguessable either way.
	if (!locals.user || !(await removeOwnedDevice(locals.user._id, objectId.toString())).ok) {
		error(404, "No such paired device.");
	}
	return json({ revoked: true });
};
