import { getOfficeEditorStatusEndpoint } from "#lib/api/v3/fileEdits.ts";
import { editorChat, fileListing } from "#lib/server/api/v3/officeEditor.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { editorStatus } from "#lib/server/euroOffice/open.ts";

export const GET = apiRoute(getOfficeEditorStatusEndpoint, async ({ locals, params, query }) => {
	const conversationId = await editorChat(locals, params.id);
	const { name, sessionContentKey, shownContentKey } = query;
	const status = await editorStatus(
		conversationId,
		name,
		sessionContentKey,
		shownContentKey ?? sessionContentKey,
		locals.appSignIn?.id
	);
	return {
		...status,
		updates: status.updates.map(fileListing),
		latest: status.latest ? { contentKey: status.latest.sha256, size: status.latest.size } : null,
	};
});

export const fallback = apiMethodNotAllowed;
