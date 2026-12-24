import { getDocumentPictureEndpoint } from "#lib/api/v3/fileEdits.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { documentPicture } from "#lib/server/files/documentPicture.ts";

export const GET = apiRoute(getDocumentPictureEndpoint, async ({ locals, params }) =>
	documentPicture(await ownedConversationId(locals, params.id), params.sha256)
);

export const fallback = apiMethodNotAllowed;
