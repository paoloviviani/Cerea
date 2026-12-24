import { snapshotOfficeEditorEndpoint } from "#lib/api/v3/fileEdits.ts";
import { editorChat, officeName } from "#lib/server/api/v3/officeEditor.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requestSnapshot } from "#lib/server/euroOffice/commandService.ts";

export const POST = apiRoute(snapshotOfficeEditorEndpoint, async ({ locals, params, body }) => {
	const conversationId = await editorChat(locals, params.id);
	const result = await requestSnapshot({
		conversationId,
		name: officeName(body.name),
		...(body.label ? { label: body.label } : {}),
		...(locals.user ? { userId: locals.user._id } : {}),
	});
	return { result };
});

export const fallback = apiMethodNotAllowed;
