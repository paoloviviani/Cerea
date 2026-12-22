/**
 * Which connectors a coding-agent session may use (ADR 0108, item 3).
 *
 * `GET ?device=&session=` answers `{ options, selected }`: the connectors a session on that
 * machine INHERITS from the user's one list in Resources -> Agents (Cerea's and that machine's
 * own), and which of them the session has on (all, without `session`). `PUT { deviceId,
 * sessionId, keys }` sets what the session has on: it only narrows, a key outside the list is
 * refused, and every inherited connector left out is off for that session. Owner only.
 */
import { error, type RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { z } from "zod";
import { getAgentDevice, requireCodeAgents } from "#lib/server/codeDevices.ts";
import {
	connectorOptions,
	getSessionConnectorKeys,
	MAX_SESSION_CONNECTORS,
	SessionConnectorsError,
	setSessionConnectorKeys,
} from "#lib/server/code/sessionConnectors.ts";

export const GET: RequestHandler = async ({ locals, url }) => {
	await requireCodeAgents(locals);
	const device = await getAgentDevice(locals, url.searchParams.get("device"));
	const userId = locals.user?._id;
	if (!userId) error(401, "Login required");
	const sessionId = url.searchParams.get("session");
	const deviceId = device._id.toString();
	const [options, selected] = await Promise.all([
		connectorOptions(userId, deviceId),
		sessionId ? getSessionConnectorKeys(userId, deviceId, sessionId) : Promise.resolve([]),
	]);
	return superjsonResponse({ options, selected });
};

const bodySchema = z.object({
	deviceId: z.string().min(1).max(64),
	sessionId: z.string().min(1).max(256),
	keys: z.array(z.string().min(1).max(300)).max(MAX_SESSION_CONNECTORS),
});

export const PUT: RequestHandler = async ({ locals, request }) => {
	await requireCodeAgents(locals);
	const parsed = bodySchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Expected { deviceId, sessionId, keys }.");
	const device = await getAgentDevice(locals, parsed.data.deviceId);
	const userId = locals.user?._id;
	if (!userId) error(401, "Login required");
	try {
		const selected = await setSessionConnectorKeys(
			userId,
			device._id.toString(),
			parsed.data.sessionId,
			parsed.data.keys
		);
		return superjsonResponse({ selected });
	} catch (err) {
		if (err instanceof SessionConnectorsError) error(400, err.message);
		throw err;
	}
};
