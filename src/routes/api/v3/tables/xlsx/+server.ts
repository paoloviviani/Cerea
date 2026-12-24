import { createTableXlsxEndpoint } from "#lib/api/v3/fileEdits.ts";
import { fromWeb } from "#lib/server/api/v3/fromWeb.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { tableXlsx } from "#lib/server/tables/exportXlsx.ts";

export const POST = apiRoute(createTableXlsxEndpoint, ({ event, body }) =>
	fromWeb(() => tableXlsx(body.content, body.title ?? "", event.request.signal))
);

export const fallback = apiMethodNotAllowed;
