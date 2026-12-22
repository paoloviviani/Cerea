import { agentsSubagents } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { toSubagent } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// The subagent surfaces, polled by the transcript on turn boundaries (never on an interval): the
// roster is session.children, and its own transcript is the ordinary agent-stream history
// (`session.sync`), mapped through the same `machineTimeline` the parent's stream uses.
export const GET = codeRoute(agentsSubagents, async ({ link, params }) => {
	const { sessions } = await callOp(() => link.sessionChildren({ sessionId: params.id }));
	return { subagents: sessions.map(toSubagent) };
});

export const fallback = codeFallback;
