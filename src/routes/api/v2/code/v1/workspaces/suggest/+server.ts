import { workspacesSuggest } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { toDirectory } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// "suggest" is also a valid workspace id: this static route is ahead of `[id=codeId]`.
export const GET = codeRoute(workspacesSuggest, async (ctx) => {
	const { prefix } = ctx.query(["prefix"]);
	const { directories } = await callOp(() => ctx.link.workspaceSuggest({ prefix }));
	return { directories: directories.map(toDirectory) };
});

export const fallback = codeFallback;
