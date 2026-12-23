import { upgradeComputerEndpoint } from "#lib/api/v3/computers.ts";
import { upgradeComputer } from "#lib/server/api/v3/computers.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const POST = apiRoute(upgradeComputerEndpoint, ({ locals, body }) =>
	upgradeComputer(locals, body.id)
);

export const fallback = apiMethodNotAllowed;
