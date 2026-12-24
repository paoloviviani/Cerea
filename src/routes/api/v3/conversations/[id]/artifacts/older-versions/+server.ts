import { deleteOlderArtifactVersionsEndpoint } from "#lib/api/v3/artifacts.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { deleteOlderVersions, PruneError } from "#lib/server/artifactVersions/prune.ts";

export const DELETE = apiRoute(
	deleteOlderArtifactVersionsEndpoint,
	async ({ locals, params, query }) => {
		const conversationId = await ownedConversationId(locals, params.id);
		try {
			const { pruned, ...counts } = await deleteOlderVersions(
				{ userId: locals.user?._id, sessionId: locals.sessionId },
				{ conversationId, identifier: query.identifier, leafMessageId: query.leafId }
			);
			return { ...counts, web: isWebSession(locals) ? { pruned } : undefined };
		} catch (err) {
			if (err instanceof PruneError) throw new ApiProblem("not_found", err.message);
			throw err;
		}
	}
);

export const fallback = apiMethodNotAllowed;
