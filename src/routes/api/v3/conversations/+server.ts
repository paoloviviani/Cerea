import {
	createConversationEndpoint,
	deleteAllConversationsEndpoint,
	listConversationsEndpoint,
} from "#lib/api/v3/conversations.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { listPage, startConversation } from "#lib/server/api/v3/conversations.ts";
import { deleteAllConversations } from "#lib/server/conversation/manage.ts";

export const GET = apiRoute(listConversationsEndpoint, ({ locals, query }) =>
	listPage(locals, query)
);

export const POST = apiRoute(createConversationEndpoint, ({ event, locals, body }) =>
	startConversation(locals, {
		model: body.model,
		projectId: body.projectId,
		knowledgeBaseIds: body.knowledgeBaseIds,
		toolApprovalOverride: body.toolApproval,
		idempotencyKey: body.idempotencyKey,
		userAgent: event.request.headers.get("user-agent") ?? undefined,
	})
);

export const DELETE = apiRoute(deleteAllConversationsEndpoint, async ({ locals }) => ({
	deleted: await deleteAllConversations(locals),
}));

export const fallback = apiMethodNotAllowed;
