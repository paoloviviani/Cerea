import { getEventsEndpoint } from "#lib/api/v3/events.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { eventStream } from "#lib/server/api/v3/events.ts";

export const GET = apiRoute(getEventsEndpoint, ({ event, locals }) =>
	eventStream(event.request, locals)
);

export const fallback = apiMethodNotAllowed;
