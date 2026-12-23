import { searchWorkspaceFilesEndpoint } from "#lib/api/v3/workspaceFiles.ts";
import { MAX_FILE_NAMES_FOUND } from "#lib/codeContract.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { linesFound, namesFound } from "#lib/server/api/v3/serialize/workspaceFiles.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireFilesAllowed, requireSearchAllowed } from "#lib/server/code/panel/files.ts";

export const GET = agentRoute(searchWorkspaceFilesEndpoint, async (ctx) => {
	const { workspaceId, in: where, q, glob, regex, caseSensitive, limit } = ctx.query;
	await requireFilesAllowed(ctx, workspaceId);
	await requireSearchAllowed(ctx, workspaceId);
	if (where === "names") {
		const query = q.trim();
		if (!query) {
			throw new ApiProblem("invalid_request", "Give something to search for.", {
				fields: ["query.q"],
			});
		}
		return namesFound(
			await callOp(() =>
				ctx.link.filesFind({
					workspaceId,
					query,
					limit: Math.min(limit ?? 50, MAX_FILE_NAMES_FOUND),
				})
			)
		);
	}
	return linesFound(
		await callOp(() =>
			ctx.link.filesGrep({
				workspaceId,
				pattern: q,
				regex: regex === "true",
				caseSensitive: caseSensitive === "true",
				...(glob ? { glob } : {}),
				limit: limit ?? 200,
			})
		)
	);
});

export const fallback = apiMethodNotAllowed;
