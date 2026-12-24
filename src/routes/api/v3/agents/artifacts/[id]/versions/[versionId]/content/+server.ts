import { getAgentArtifactContentEndpoint } from "#lib/api/v3/artifacts.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { objectIdFrom } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { SHA256_HEX } from "#lib/server/blobs/contentAddressed.ts";
import { openAgentCopy } from "#lib/server/code/panel/artifacts.ts";
import { agentVersionId } from "#lib/server/transfer/agentArtifacts.ts";

export const GET = apiRoute(
	getAgentArtifactContentEndpoint,
	async ({ locals, params, query }) => {
		const id = objectIdFrom(params.id);
		const answer =
			locals.user && id && SHA256_HEX.test(params.versionId)
				? await openAgentCopy(
						locals.user._id,
						id,
						(version) => agentVersionId(version) === params.versionId,
						query.file ?? null
					)
				: "No such file.";
		if (typeof answer === "string") throw new ApiProblem("not_found", answer);
		return answer;
	},
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
