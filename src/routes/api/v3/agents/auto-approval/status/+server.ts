import { getAutoApprovalStatusEndpoint } from "#lib/api/v3/agentSettings.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { autoApprovalAvailability } from "#lib/server/agentReview.ts";

export const GET = apiRoute(
	getAutoApprovalStatusEndpoint,
	({ locals }) => {
		if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
		return autoApprovalAvailability(locals.user._id, locals.token);
	},
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
