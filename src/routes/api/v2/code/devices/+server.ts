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
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { ringComputers } from "#lib/server/bus/channels.ts";
import {
	confirmPendingDevice,
	setDeviceNeverReview,
	startDeviceUpgrade,
	type UpgradeRefusal,
} from "#lib/server/code/deviceActions.ts";
import { getOwnedDevice, listDevices, requireCodeAgents } from "#lib/server/codeDevices.ts";
import { removeOwnedDevice } from "#lib/server/code/removeDevice.ts";
import { setAgentUse, type AgentUseRefusal } from "#lib/server/code/agentUse.ts";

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

const UPGRADE_STATUS: Record<UpgradeRefusal, number> = {
	not_paired: 409,
	offline: 409,
	not_in_place: 409,
	current: 409,
	running: 409,
	refused: 409,
	unavailable: 503,
	failed: 502,
};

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
		ringComputers(userId);
		return superjsonResponse({ agentUse: parsed.data.value });
	}
	const device = await getOwnedDevice(locals, id.data);
	if (parsed.data.action === "upgrade") {
		const result = await startDeviceUpgrade(device, userId);
		if (!result.ok) error(UPGRADE_STATUS[result.reason], result.message);
		const { upgrade, unconfirmed } = result;
		return json({ started: true, upgrade, ...(unconfirmed ? { unconfirmed } : {}) });
	}
	if (parsed.data.action === "never-review") {
		if (!(await setDeviceNeverReview(userId, device._id, parsed.data.value))) {
			error(404, "No such paired device.");
		}
		return superjsonResponse({ neverReview: parsed.data.value });
	}
	if (!(await confirmPendingDevice(device)))
		error(409, "That device is not awaiting confirmation.");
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
	ringComputers(locals.user._id);
	return json({ revoked: true });
};
