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

type Where = { event: RequestEvent; link: MachineLink; deviceId: string };

/** A change to one agent, audited as sent or refused; galopin answers the list after it. */
async function change(
	{ event, deviceId }: Where,
	audit: { action: string; name: string },
	send: () => Promise<unknown>
) {
	const row = { ...audit, deviceId, appSignInId: event.locals.appSignIn?.id };
	try {
		const set = await callOp(send);
		await recordCodeAudit(event, { ...row, outcome: "sent" });
		return parseMachineAgents(set).map(item);
	} catch (err) {
		await recordCodeAudit(event, { ...row, outcome: "refused" });
		throw err;
	}
}

/** galopin checks that the agent is ready, and says the new default in the hello it then sends. */
export const setDefaultAgent = (where: Where, engine: string) =>
	change(where, { action: "agents.setDefault", name: engine }, () =>
		where.link.agentsSetDefault({ engine })
	);

/** Whose settings the agent runs with (ADR 0180): it restarts, so it reads `starting` first. */
export const setAgentSetup = (where: Where, engine: string, setup: "cerea" | "own") =>
	change(where, { action: `agents.setSetup.${setup}`, name: engine }, () =>
		where.link.agentsSetSetup({ engine, setup })
	);

/** Cerea's tools in the agent's own settings: the one write galopin makes there, on request. */
export const setAgentTools = (where: Where, engine: string, install: boolean) =>
	change(
		where,
		{ action: install ? "agents.tools.add" : "agents.tools.remove", name: engine },
		() => where.link.agentsTools({ engine, install })
	);
