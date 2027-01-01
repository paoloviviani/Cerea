import { testAutoApprovalEndpoint } from "#lib/api/v3/agentSettings.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { reviewTester } from "#lib/server/agentReview.ts";
import { testReviewer } from "#lib/server/code/panel/autoApproval.ts";

export const POST = apiRoute(
	testAutoApprovalEndpoint,
	({ locals, body }) => {
		if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
		const run = reviewTester();
		if (!run) throw new ApiProblem("unavailable", "The standard-case test is not available here.");
		return testReviewer(run, locals.user._id, body, locals.token);
	},
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
