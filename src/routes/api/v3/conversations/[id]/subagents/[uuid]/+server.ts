import {
	deleteSubAgentEndpoint,
	getSubAgentEndpoint,
	updateSubAgentEndpoint,
} from "#lib/api/v3/tasks.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { readSubAgent } from "#lib/server/api/v3/tasks.ts";
import { deleteSubAgent, setSubAgentArchived } from "#lib/server/subAgentTranscripts/marks.ts";

export const GET = apiRoute(getSubAgentEndpoint, async ({ locals, params, query }) =>
	readSubAgent(await ownedConversationId(locals, params.id), params.uuid, query)
);

// Both look the card up in the caller's own chat: a session without sign-in has them too.
export const PATCH = apiRoute(updateSubAgentEndpoint, async ({ locals, params, body }) => {
	await setSubAgentArchived(locals, params.id, params.uuid, body.archived);
	return undefined;
});

export const DELETE = apiRoute(deleteSubAgentEndpoint, async ({ locals, params }) => {
	await deleteSubAgent(locals, params.id, params.uuid);
	return undefined;
});

export const fallback = apiMethodNotAllowed;
