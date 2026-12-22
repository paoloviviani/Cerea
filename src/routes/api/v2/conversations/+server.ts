import type { RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { CONV_NUM_PER_PAGE, MAX_TITLE_QUERY_LENGTH } from "#lib/constants/pagination.ts";
import { buildSnippet } from "#lib/server/contentSearch.ts";
import { listConversations } from "#lib/server/conversation/list.ts";
import { deleteAllConversations } from "#lib/server/conversation/manage.ts";

export const GET: RequestHandler = async ({ locals, url }) => {
	requireAuth(locals);

	const pageSize = CONV_NUM_PER_PAGE;
	const p = parseInt(url.searchParams.get("p") ?? "0") || 0;
	const q = (url.searchParams.get("q") ?? "").trim().slice(0, MAX_TITLE_QUERY_LENGTH);

	const { rows, hasMore } = await listConversations(locals, {
		q,
		archived: url.searchParams.get("archived") === "1",
		content: url.searchParams.get("content") === "1",
		skip: p * pageSize,
		limit: pageSize,
	});
	const res = rows.map((conv) => {
		const snippet = conv.messages ? buildSnippet(conv.messages, q) : undefined;
		return {
			_id: conv._id,
			id: conv._id, // legacy param iOS
			title: conv.title,
			updatedAt: conv.updatedAt,
			lastActivityAt: conv.lastActivityAt ?? conv.updatedAt,
			model: conv.model,
			modelId: conv.model, // legacy param iOS
			// A string, not an ObjectId: the sidebar compares it against ids the
			// projects API returns, and those are strings.
			...(conv.projectId ? { projectId: conv.projectId.toString() } : {}),
			// The user typed this title: "Regenerate title" is not offered on it.
			...(conv.titleSource === "user" ? { titleByUser: true } : {}),
			// A scheduled run answered here and its owner has not opened it since.
			...(conv.scheduledUnread ? { unread: true } : {}),
			...(conv.archivedAt ? { archivedAt: conv.archivedAt } : {}),
			...(snippet ? { snippet } : {}),
		};
	});

	return superjsonResponse({ conversations: res, hasMore });
};

export const DELETE: RequestHandler = async ({ locals }) => {
	requireAuth(locals);
	return superjsonResponse(await deleteAllConversations(locals));
};
