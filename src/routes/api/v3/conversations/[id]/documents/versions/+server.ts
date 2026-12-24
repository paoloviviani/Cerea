import { createDocumentVersionEndpoint } from "#lib/api/v3/fileEdits.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ArtifactEditError, ackLock, saveUserVersion } from "#lib/server/artifactEdits/store.ts";

const CODES = {
	400: "unsupported_file_type",
	404: "not_found",
	409: "conflict",
	413: "file_too_large",
} as const;

export const POST = apiRoute(createDocumentVersionEndpoint, async ({ locals, params, body }) => {
	const conversationId = await ownedConversationId(locals, params.id);
	const { key, ...request } = body;
	try {
		const saved = await saveUserVersion(conversationId, { ...request, session: key });
		if (request.beforeAssistant) await ackLock(conversationId, request.identifier, key);
		const { at, ...edit } = saved.edit;
		return { ...saved, edit: { ...edit, createdAt: at } };
	} catch (err) {
		if (!(err instanceof ArtifactEditError)) throw err;
		const code = CODES[err.status as keyof typeof CODES];
		if (!code) throw err;
		throw new ApiProblem(code, err.message);
	}
});

export const fallback = apiMethodNotAllowed;
