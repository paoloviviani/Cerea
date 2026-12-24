import { createSlidesPdfEndpoint } from "#lib/api/v3/fileEdits.ts";
import { fromWeb } from "#lib/server/api/v3/fromWeb.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { slidesPdf } from "#lib/server/slides/exports.ts";

export const POST = apiRoute(createSlidesPdfEndpoint, ({ event, body }) =>
	fromWeb(() => slidesPdf(body, event.request.signal), { 500: "upstream_error" })
);

export const fallback = apiMethodNotAllowed;
