import { getAutoApprovalEndpoint, updateAutoApprovalEndpoint } from "#lib/api/v3/agentSettings.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { changeReviewSettings, reviewSettingsView } from "#lib/server/code/panel/autoApproval.ts";
import type { PermissionStep } from "#lib/types/machineProtocol.ts";

export const GET = apiRoute(
	getAutoApprovalEndpoint,
	({ locals }) => {
		if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
		return reviewSettingsView(locals, locals.user._id);
	},
	{ before: requireAgents }
);

export const PATCH = apiRoute(
	updateAutoApprovalEndpoint,
	async ({ locals, body }) => {
		if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
		await changeReviewSettings(locals, locals.user._id, {
			...body,
			sessionStartStep: body.sessionStartStep as PermissionStep | undefined,
		});
		return reviewSettingsView(locals, locals.user._id);
	},
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
