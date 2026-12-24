/**
 * `apiRoute` for what is done on one of the user's computers. Before the body is read: a recent
 * sign-in (the entry's) and the right to coding agents. Then the computer the request names, which
 * must be the user's, confirmed and one that runs agents, and its live link.
 *
 * These are the checks of the code panel's own wrapper (`codeRoute`), in its order. The
 * deployment's switches, the computer's policy and its capabilities are the call's, from the code
 * both routes share (`server/code/panel/`). An offline computer is found out by asking it
 * (`callOp`), after those.
 */
import type { RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import type { Endpoint } from "#lib/api/v3/define.ts";
import { getAgentDevice, getPairedDevice, requireCodeAgents } from "#lib/server/codeDevices.ts";
import { MachineLink } from "#lib/server/code/machines.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { apiRoute, type ApiContext, type Before, type Result } from "./route.ts";

export type AgentEndpoint = Endpoint & { access: "user"; recentSignIn: true };

export interface AgentContext<E extends AgentEndpoint> extends ApiContext<E> {
	/** The computer named by `computerId`: the user's, and confirmed. */
	device: CodeDevice;
	deviceId: string;
	link: MachineLink;
}

/**
 * The right to coding agents, as `before` for an `apiRoute` of this area that names no computer.
 * `agentGuards.spec.ts` looks for this very function: a route's other checks go in its handler.
 */
export const requireAgents: Before = ({ locals }) => requireCodeAgents(locals);

/** The `computerId` fields of an entry's query and body. */
const computerFields = (entry: Pick<Endpoint, "query" | "body">) =>
	[entry.query, entry.body].flatMap((schema) =>
		schema instanceof z.ZodObject && "computerId" in schema.shape
			? [schema.shape.computerId as z.ZodType]
			: []
	);

export const namesComputer = (entry: Pick<Endpoint, "query" | "body">) =>
	computerFields(entry).length > 0;

const AGENT_ROUTE = Symbol.for("cerea.agentRoute");

export const isAgentRoute = (handler: unknown) =>
	typeof handler === "function" && AGENT_ROUTE in handler;

export function agentRoute<E extends AgentEndpoint>(
	entry: E,
	handler: (ctx: AgentContext<E>) => Result<E> | Promise<Result<E>>,
	/**
	 * `anyStatus`: also a computer that is not confirmed or was revoked, for what only reads what
	 * Cerea keeps of it.
	 */
	{ anyStatus = false }: { anyStatus?: boolean } = {}
): RequestHandler {
	const fields = computerFields(entry);
	if (fields.length !== 1 || fields[0].safeParse(undefined).success) {
		throw new Error(`${entry.name} must require computerId, in its query or its body.`);
	}
	const route = apiRoute(
		entry,
		async (ctx) => {
			const { query, body } = ctx as { query: object; body: object };
			const { computerId } = { ...query, ...body } as { computerId?: string };
			const owned = anyStatus ? getAgentDevice : getPairedDevice;
			const device = await owned(ctx.locals, computerId);
			const deviceId = device._id.toString();
			return handler({ ...ctx, device, deviceId, link: new MachineLink(deviceId) });
		},
		{ before: requireAgents }
	);
	return Object.assign(route, { [AGENT_ROUTE]: true });
}
