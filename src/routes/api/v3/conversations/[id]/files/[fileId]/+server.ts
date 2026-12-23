import { getConversationFileEndpoint } from "#lib/api/v3/files.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId, publicFile } from "#lib/server/files/apiFiles.ts";
import { findConversationFile } from "#lib/server/files/conversationFiles.ts";

export const GET = apiRoute(getConversationFileEndpoint, async ({ locals, params, query }) => {
	const conversation = await ownedConversationId(locals, params.id);
	const file = await findConversationFile(conversation, params.fileId, { leafId: query.leafId });
	if (!file) throw new ApiProblem("not_found", "There is no such file.");
	return publicFile(file);
});

export const fallback = apiMethodNotAllowed;
