import { getFileVersionPreviewEndpoint } from "#lib/api/v3/fileEdits.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId } from "#lib/server/files/apiFiles.ts";
import { versionPreview } from "#lib/server/files/versionPreview.ts";

export const GET = apiRoute(
	getFileVersionPreviewEndpoint,
	async ({ event, locals, params, query }) => {
		const conversation = await ownedConversationId(locals, params.id);
		return versionPreview(conversation, params.fileId, params.versionId, {
			leafId: query.leafId,
			signal: event.request.signal,
		});
	}
);

export const fallback = apiMethodNotAllowed;
