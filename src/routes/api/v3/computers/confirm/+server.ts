import { confirmComputerEndpoint } from "#lib/api/v3/computers.ts";
import { confirmComputer } from "#lib/server/api/v3/computers.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const POST = apiRoute(confirmComputerEndpoint, ({ locals, body }) =>
	confirmComputer(locals, body.id)
);

export const fallback = apiMethodNotAllowed;
