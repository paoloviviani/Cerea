/**
 * The tools one of the user's own local servers offers, for a settings screen: the web's detail
 * sheet and `GET /api/v3/connectors/detail`.
 */
import { resolveLocalSelection } from "#lib/server/mcp/local.ts";
import { parseLocalConnectorId } from "#lib/server/mcp/localUrl.ts";
import { getOpenAiToolsForMcp } from "#lib/server/mcp/tools.ts";
import type { LocalToolsAnswer } from "#lib/types/LocalConnectors.ts";
import type { ObjectId } from "mongodb";

/**
 * The listing is the one a turn uses: the same ownership check (only a paired device of the caller
 * resolves) and the same per-server cache, so asking does not cost a fresh round trip when a chat
 * just listed it. Null when the id names nothing of this user's; `error` when it cannot be listed
 * now (machine offline, server disabled, listing failed).
 */
export async function localTools(userId: ObjectId, id: string): Promise<LocalToolsAnswer | null> {
	if (!parseLocalConnectorId(id)) return null;
	const { servers, unavailable } = await resolveLocalSelection({ connectorIds: [id], userId });
	if (servers.length === 0 && unavailable.length === 0) return null;
	if (servers.length === 0) return { error: unavailable[0].reason };

	const listing = await getOpenAiToolsForMcp(servers, { markUntrusted: false });
	if (listing.unavailable.length > 0) return { error: listing.unavailable[0].reason };
	const descriptions = new Map(
		listing.tools.map((tool) => [tool.function.name, tool.function.description])
	);
	return {
		tools: Object.values(listing.mapping).map((mapped) => ({
			name: mapped.tool,
			...(descriptions.get(mapped.fnName) ? { description: descriptions.get(mapped.fnName) } : {}),
		})),
	};
}
