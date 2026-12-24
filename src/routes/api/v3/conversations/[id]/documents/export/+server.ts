import { exportDocumentEndpoint } from "#lib/api/v3/fileEdits.ts";
import { fromWeb } from "#lib/server/api/v3/fromWeb.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { downloadDocument } from "#lib/server/artifactEdits/documentFile.ts";

export const GET = apiRoute(exportDocumentEndpoint, async ({ event, locals, params, query }) => {
	const response = await fromWeb(() =>
		downloadDocument(
			{ locals, params },
			query.identifier,
			query.version ?? 0,
			query.format,
			event.request.signal
		)
	);
	response.headers.set("X-Content-Type-Options", "nosniff");
	return response;
});

export const fallback = apiMethodNotAllowed;
