import { getFileVersionContentEndpoint } from "#lib/api/v3/files.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId } from "#lib/server/files/apiFiles.ts";
import { findVersionContent } from "#lib/server/files/conversationFiles.ts";
import { serveVersion } from "#lib/server/files/serveVersion.ts";

export const GET = apiRoute(getFileVersionContentEndpoint, async ({ event, locals, ...input }) => {
	const { id, fileId, versionId } = input.params;
	const conversation = await ownedConversationId(locals, id);
	const found = await findVersionContent(conversation, fileId, versionId, {
		leafId: input.query.leafId,
	});
	if (!found) throw new ApiProblem("not_found", "There is no such version of this file.");
	return serveVersion(found, event.request, input.query.thumb ? Number(input.query.thumb) : null);
});

export const fallback = apiMethodNotAllowed;
