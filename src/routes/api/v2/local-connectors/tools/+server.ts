/**
 * The tools one of the caller's own local servers offers, for the connector detail sheet.
 *
 * `GET ?id=local:<deviceId>:<server>`. The listing is the one a turn uses: the same
 * `resolveLocalSelection` ownership check (only a paired device of the caller resolves) and the
 * same per-server cache behind `getOpenAiToolsForMcp`, so opening the sheet does not cost a fresh
 * round trip to the machine when a chat just listed it. An id naming somebody else's machine, a
 * machine that is not paired any more or garbage is a 404, like every other local-connectors
 * route: telling those apart would confirm another person's machine exists.
 *
 * A server that cannot be listed right now (machine offline, server disabled, listing failed) is
 * a 200 with `error` set to the reason: the sheet shows it, and the caller did nothing wrong.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { requireLocalConnectors } from "#lib/server/localConnectors.ts";
import { localTools } from "#lib/server/mcp/localTools.ts";

export const GET: RequestHandler = async ({ locals, url }) => {
	const { userId } = requireLocalConnectors(locals);
	const answer = await localTools(userId, url.searchParams.get("id") ?? "");
	if (!answer) error(404, "No such local connector.");
	return json(answer);
};
