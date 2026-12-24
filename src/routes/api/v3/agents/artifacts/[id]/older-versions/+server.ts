import { deleteOlderAgentArtifactVersionsEndpoint } from "#lib/api/v3/artifacts.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { objectIdFrom } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { pruneAgentCopy } from "#lib/server/code/panel/artifacts.ts";
import { agentVersionId } from "#lib/server/transfer/agentArtifacts.ts";

export const DELETE = apiRoute(
	deleteOlderAgentArtifactVersionsEndpoint,
	async ({ locals, params }) => {
		const id = objectIdFrom(params.id);
		const result = locals.user && id ? await pruneAgentCopy(locals.user._id, id) : null;
		if (!result) throw new ApiProblem("not_found", "No such artifact.");
		const { versions, ...counts } = result;
		return { ...counts, keptVersionIds: versions.map(agentVersionId) };
	},
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
