import { createDocumentFileEndpoint } from "#lib/api/v3/fileEdits.ts";
import { fileListing } from "#lib/server/api/v3/officeEditor.ts";
import { fromWeb } from "#lib/server/api/v3/fromWeb.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { makeWordFile } from "#lib/server/artifactEdits/documentFile.ts";

export const POST = apiRoute(
	createDocumentFileEndpoint,
	async ({ event, locals, params, body }) => {
		const made = await fromWeb(
			() => makeWordFile({ locals, params }, body, event.request.signal),
			// The chat's saved files are full.
			{ 413: "file_too_large" }
		);
		const { runKey, files } = made.update;
		return {
			name: made.name,
			record: fileListing({ messageId: body.messageId, runKey, files }),
		};
	}
);

export const fallback = apiMethodNotAllowed;
