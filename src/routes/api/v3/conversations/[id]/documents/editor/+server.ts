import { documentEditorEndpoint } from "#lib/api/v3/fileEdits.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ackLock, beat, closeEditor } from "#lib/server/artifactEdits/store.ts";

export const POST = apiRoute(documentEditorEndpoint, async ({ locals, params, body }) => {
	const conversationId = await ownedConversationId(locals, params.id);
	const { identifier, key, action } = body;
	if (action === "beat") return beat(conversationId, identifier, key);
	if (action === "ack") await ackLock(conversationId, identifier, key);
	else await closeEditor(conversationId, identifier, key);
	return { locked: false };
});

export const fallback = apiMethodNotAllowed;
