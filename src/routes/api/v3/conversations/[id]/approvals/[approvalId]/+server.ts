import { answerApprovalEndpoint } from "#lib/api/v3/approvals.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { answerApproval } from "#lib/server/api/v3/approvals.ts";

export const POST = apiRoute(answerApprovalEndpoint, ({ event, params, body }) =>
	answerApproval(event, params, body)
);

export const fallback = apiMethodNotAllowed;
