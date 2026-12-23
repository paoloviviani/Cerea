/**
 * A user switching one connector on or off (ADR 0104), for `/api/v2/mcp/switches` and
 * `/api/v3/connectors`. A refusal is an `error()` both know how to answer.
 *
 * `key` is `base:<name>` for a `.env` server, `connector:<id>` for an administrator's or the
 * user's own connector, or the `local:` id of a server on one of their machines. A connector the
 * deployment locked cannot be switched off, and one it switched off is not theirs to switch on.
 */
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import {
	baseKey,
	connectorKey,
	isLocalKey,
	loadPolicies,
	MAX_SWITCHES,
	policyIn,
	setSwitch,
} from "#lib/server/mcp/deploymentModes.ts";
import { getMcpServers } from "#lib/server/mcp/registry.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { ringConnectors } from "#lib/server/bus/channels.ts";
import { findOwnedRow } from "#lib/server/identity/ownedRow.ts";

/** Returns whether the connector is on afterwards. */
export async function switchConnector(
	userId: ObjectId,
	key: string,
	enabled: boolean
): Promise<boolean> {
	return (await prepareSwitch(userId, key, enabled))();
}

/**
 * Refuses what cannot be switched, and returns the write: for a request that also changes the
 * connector, so that neither happens unless both can.
 */
export async function prepareSwitch(
	userId: ObjectId,
	key: string,
	enabled: boolean
): Promise<() => Promise<boolean>> {
	if (key.startsWith("base:")) {
		if (!getMcpServers().some((s) => baseKey(s.name) === key)) error(404, "No such connector.");
	} else if (key.startsWith("connector:")) {
		const id = key.slice("connector:".length);
		const row = ObjectId.isValid(id)
			? await collections.mcpConnectors.findOne(
					{
						_id: new ObjectId(id),
						$or: [{ userId: await ownerFilterValue(userId) }, { scope: "deployment" }],
					},
					{ projection: { scope: 1 } }
				)
			: null;
		if (!row) error(404, "No such connector.");
		// The database reads an id in either case: only the row's own spelling is a key.
		if (key !== connectorKey(row._id.toString())) error(404, "No such connector.");
	} else if (isLocalKey(key)) {
		// Only a server on one of this user's own machines.
		const { localConnectorViews } = await import("#lib/server/mcp/local.ts");
		if (!(await localConnectorViews(userId)).some((view) => view.key === key)) {
			error(404, "No such connector.");
		}
	} else {
		error(404, "No such connector.");
	}

	const row = await findOwnedRow(
		collections.connectorSwitches,
		userId,
		{},
		{ projection: { off: 1, on: 1 } }
	);
	const kept = [...(row?.off ?? []), ...(row?.on ?? [])];
	if (!kept.includes(key) && kept.length >= MAX_SWITCHES) {
		error(400, "Too many connectors switched; switch some back first.");
	}

	const policy = policyIn(await loadPolicies(), key);
	if (policy.mode === "off") error(404, "No such connector.");
	if (policy.mode === "locked" && !enabled) {
		error(409, "Your administrator keeps this connector on, so it cannot be turned off.");
	}
	return async () => {
		await setSwitch(userId, key, enabled);
		ringConnectors(userId);
		return policy.mode === "locked" ? true : enabled;
	};
}
