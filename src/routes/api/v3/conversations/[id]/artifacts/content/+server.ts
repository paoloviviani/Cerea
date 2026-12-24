import { getTextArtifactContentEndpoint } from "#lib/api/v3/artifacts.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { artifactDownload, latestArtifactFile } from "#lib/server/artifactsList.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";

export const GET = apiRoute(getTextArtifactContentEndpoint, async ({ locals, params, query }) => {
	const id = await ownedConversationId(locals, params.id);
	const file = await latestArtifactFile(ownerCondition(locals), id, query.identifier);
	if (!file) throw new ApiProblem("not_found", "No such artifact.");
	return artifactDownload(file);
});

export const fallback = apiMethodNotAllowed;
