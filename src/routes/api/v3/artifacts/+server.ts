import { listArtifactsEndpoint } from "#lib/api/v3/artifacts.ts";
import { artifactsPage } from "#lib/server/api/v3/artifacts.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const GET = apiRoute(listArtifactsEndpoint, ({ locals, query }) =>
	artifactsPage(locals, query)
);

export const fallback = apiMethodNotAllowed;
