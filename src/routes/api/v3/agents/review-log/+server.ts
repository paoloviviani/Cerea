import { listReviewLogEndpoint } from "#lib/api/v3/agentSettings.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { reviewLogPage } from "#lib/server/api/v3/agentSettings.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const GET = apiRoute(
	listReviewLogEndpoint,
	({ locals, query }) => {
		if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
		return reviewLogPage(locals.user._id, query);
	},
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
