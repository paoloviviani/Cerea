import { createSlidesPptxEndpoint } from "#lib/api/v3/fileEdits.ts";
import { fromWeb } from "#lib/server/api/v3/fromWeb.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { slidesPptx } from "#lib/server/slides/exports.ts";

export const POST = apiRoute(createSlidesPptxEndpoint, ({ event, body }) =>
	fromWeb(() => slidesPptx(body.content, event.request.signal))
);

export const fallback = apiMethodNotAllowed;
