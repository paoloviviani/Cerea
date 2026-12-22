import { answerCodeRunEndpoint } from "#lib/api/v3/codeRuns.ts";
import { answerCodeRun } from "#lib/server/api/v3/codeRuns.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const POST = apiRoute(answerCodeRunEndpoint, ({ locals, params, body }) =>
	answerCodeRun(locals, params, body)
);

export const fallback = apiMethodNotAllowed;
