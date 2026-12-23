/**
 * The user's computers as one list, whatever each is used for: what the Agents panel and
 * Resources > Connectors show between them (`/api/v3/computers` and the event feed).
 *
 * Two rights, each with the gate its web list has: coding agents (`code_agents`, per user) and
 * local connectors (the deployment switch, as `requireLocalConnectors`). A user sees a computer
 * when one of the lists they may read holds it, and does nothing to one they do not see.
 */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { codeAgentsAllowedFor, localConnectorsEnabled } from "#lib/server/codeEnabled.ts";
import { servesLocalConnectors } from "#lib/server/mcp/local.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { machineMode } from "#lib/types/machineProtocol.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";

export interface ComputerRights {
	agents: boolean;
	connectors: boolean;
}

export async function computerRights(locals: App.Locals): Promise<ComputerRights> {
	return {
		agents: await codeAgentsAllowedFor(locals),
		connectors: localConnectorsEnabled(),
	};
}

export const anyRight = (rights: ComputerRights) => rights.agents || rights.connectors;

/** The rows `listDevices` answers: agent computers, one the gateway revoked included. */
export const inAgentsList = (device: CodeDevice) =>
	(device.status !== "revoked" || device.revokedAt !== undefined) &&
	machineMode(device.machine) !== "connectors";

/** The rows `localMachineViews` answers. */
export const inConnectorsList = (device: CodeDevice) =>
	device.status !== "revoked" &&
	(machineMode(device.machine) === "connectors" ||
		(device.status === "paired" && servesLocalConnectors(device)));

const visible = (device: CodeDevice, rights: ComputerRights) =>
	(rights.agents && inAgentsList(device)) || (rights.connectors && inConnectorsList(device));

/** Every computer of the user's that a list could hold, whatever their rights, one query. */
export async function ownedComputers(userId: ObjectId): Promise<CodeDevice[]> {
	return collections.codeDevices
		.find({
			userId: await ownerFilterValue(userId),
			$or: [{ status: { $ne: "revoked" } }, { revokedAt: { $exists: true } }],
		})
		.toArray();
}

/** The computers the user sees. */
export async function visibleComputers(
	userId: ObjectId,
	rights: ComputerRights
): Promise<CodeDevice[]> {
	if (!anyRight(rights)) return [];
	return (await ownedComputers(userId)).filter((device) => visible(device, rights));
}

/** One computer the user sees, or null: another user's reads like one that does not exist. */
export async function visibleComputer(
	userId: ObjectId,
	rights: ComputerRights,
	id: string
): Promise<CodeDevice | null> {
	if (!anyRight(rights) || !ObjectId.isValid(id)) return null;
	const device = await collections.codeDevices.findOne({
		_id: new ObjectId(id),
		userId: await ownerFilterValue(userId),
	});
	return device && visible(device, rights) ? device : null;
}
