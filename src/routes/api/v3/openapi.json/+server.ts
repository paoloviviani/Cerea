import { buildOpenApi } from "#lib/api/v3/document.ts";
import { openApiEndpoint } from "#lib/api/v3/openapi.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

let document: ReturnType<typeof buildOpenApi> | undefined;

export const GET = apiRoute(openApiEndpoint, () => (document ??= buildOpenApi(ENDPOINTS)));

export const fallback = apiMethodNotAllowed;
