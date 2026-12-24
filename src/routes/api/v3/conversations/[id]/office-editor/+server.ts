import { openOfficeEditorEndpoint } from "#lib/api/v3/fileEdits.ts";
import { fromWeb } from "#lib/server/api/v3/fromWeb.ts";
import { editorChat, officeName } from "#lib/server/api/v3/officeEditor.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { euroOfficeHealth } from "#lib/server/euroOffice/health.ts";
import { openEditor } from "#lib/server/euroOffice/open.ts";

export const POST = apiRoute(openOfficeEditorEndpoint, async ({ locals, params, body }) => {
	const conversationId = await editorChat(locals, params.id);
	const { contentKey, language: lang, ...rest } = body;
	officeName(rest.name);
	if (!(await euroOfficeHealth())?.reachable) {
		throw new ApiProblem("unavailable", "The Office editor is not available.");
	}
	const { sessionSha, ...session } = await fromWeb(() =>
		openEditor(locals, conversationId, { ...rest, lang, sha256: contentKey })
	);
	return { ...session, sessionContentKey: sessionSha };
});

export const fallback = apiMethodNotAllowed;
