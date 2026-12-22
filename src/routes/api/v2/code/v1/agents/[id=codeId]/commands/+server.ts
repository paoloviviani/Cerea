import { agentsCommands } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { toCommand } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// The `/` menu's backend half (PROTOCOL.md §6 backend.commands): the session's workspace's slash
// commands with their origins, shell facts and template hashes, and never a template. A backend
// without the capability answers unsupported, which maps to the 404 the composer reads as "panel
// commands only".
export const GET = codeRoute(agentsCommands, async ({ link, params }) => {
	const { commands } = await callOp(() => link.backendCommands({ sessionId: params.id }));
	return { commands: commands.map(toCommand) };
});

export const fallback = codeFallback;
