import { checkSlidesPptxEndpoint } from "#lib/api/v3/fileEdits.ts";
import { fromWeb } from "#lib/server/api/v3/fromWeb.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { slidesPptxCheck } from "#lib/server/slides/exports.ts";

export const POST = apiRoute(checkSlidesPptxEndpoint, ({ body }) =>
	fromWeb(() => slidesPptxCheck(body.content))
);

export const fallback = apiMethodNotAllowed;
