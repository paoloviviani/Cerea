import { createDiagramEndpoint } from "#lib/api/v3/fileEdits.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { diagramPicture } from "#lib/server/documents/diagramPicture.ts";

export const POST = apiRoute(createDiagramEndpoint, ({ body, locals }) =>
	diagramPicture(locals, body.source, body.format)
);

export const fallback = apiMethodNotAllowed;
