import { listApprovalsEndpoint } from "#lib/api/v3/approvals.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { listApprovals } from "#lib/server/api/v3/approvals.ts";

export const GET = apiRoute(listApprovalsEndpoint, ({ event, query }) =>
	listApprovals(event, query)
);

export const fallback = apiMethodNotAllowed;
