import { pauseCodeRunEndpoint } from "#lib/api/v3/codeRuns.ts";
import { pauseCodeRun } from "#lib/server/api/v3/codeRuns.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const POST = apiRoute(pauseCodeRunEndpoint, ({ locals, params }) =>
	pauseCodeRun(locals, params)
);

export const fallback = apiMethodNotAllowed;
