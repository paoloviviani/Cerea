import { getContentPreviewEndpoint } from "#lib/api/v3/fileEdits.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId } from "#lib/server/files/apiFiles.ts";
import { contentPreview } from "#lib/server/files/versionPreview.ts";

export const GET = apiRoute(getContentPreviewEndpoint, async ({ event, locals, params, query }) => {
	const conversation = await ownedConversationId(locals, params.id);
	return contentPreview(conversation._id, params.contentKey, {
		name: query.name,
		signal: event.request.signal,
	});
});

export const fallback = apiMethodNotAllowed;
