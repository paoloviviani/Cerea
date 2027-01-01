/**
 * The agents galopin found on a computer (PROTOCOL.md §6 `agents.list`), and which of them is the
 * default. galopin owns both; an older one answers `unsupported`.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import { parseMachineAgents } from "#lib/types/machineProtocol.ts";
import { callOp } from "./errors.ts";

const item = ({ backend, ...agent }: ReturnType<typeof parseMachineAgents>[number]) => ({
	...agent,
	...(backend ? { engineId: backend } : {}),
});

export async function listInstalledAgents(link: MachineLink) {
	return parseMachineAgents(await callOp(() => link.agentsList())).map(item);
}

/** galopin checks that the agent is ready, and says the new default in the hello it then sends. */
export async function setDefaultAgent(
	{ event, link, deviceId }: { event: RequestEvent; link: MachineLink; deviceId: string },
	engine: string
) {
	const audit = { action: "agents.setDefault", deviceId, name: engine };
	const withSignIn = { ...audit, appSignInId: event.locals.appSignIn?.id };
	try {
		const set = await callOp(() => link.agentsSetDefault({ engine }));
		await recordCodeAudit(event, { ...withSignIn, outcome: "sent" });
		return parseMachineAgents(set).map(item);
	} catch (err) {
		await recordCodeAudit(event, { ...withSignIn, outcome: "refused" });
		throw err;
	}
}
