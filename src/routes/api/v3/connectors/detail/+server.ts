import { getConnectorEndpoint } from "#lib/api/v3/connectors.ts";
import { connectorDetail } from "#lib/server/api/v3/connectors.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const GET = apiRoute(getConnectorEndpoint, ({ locals, query }) =>
	connectorDetail(locals, query.id)
);

export const fallback = apiMethodNotAllowed;
