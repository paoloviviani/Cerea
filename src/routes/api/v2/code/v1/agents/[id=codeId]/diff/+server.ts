import { agentsDiff } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { toFileChanges } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(agentsDiff, async ({ link, params }) => {
	const { files } = await callOp(() => link.sessionDiff({ sessionId: params.id }));
	return { files: toFileChanges(files) };
});

export const fallback = codeFallback;
