import { getAutoApprovalEndpoint, updateAutoApprovalEndpoint } from "#lib/api/v3/agentSettings.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { getUserReviewSettings } from "#lib/server/agentReview.ts";
import { reviewSettingsView, saveReviewSettings } from "#lib/server/code/panel/autoApproval.ts";
import { serializedFor } from "#lib/server/code/relay/limits.ts";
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
		const userId = locals.user._id;
		// One change at a time, so that two do not put back what the other switched off.
		await serializedFor(`review-settings:${userId.toHexString()}`, async () => {
			const stored = await getUserReviewSettings(userId);
			const given = Object.fromEntries(
				Object.entries(body).filter(([, value]) => value !== undefined)
			) as typeof body;
			await saveReviewSettings(locals, userId, {
				enabled: stored.enabled,
				decisionModelId: stored.decisionModelId,
				threshold: stored.threshold,
				instructions: stored.instructions,
				maxPerHourPerMachine: stored.maxPerHourPerMachine,
				...given,
				perClass: { ...stored.perClass, ...given.perClass },
				sessionStartStep: given.sessionStartStep as PermissionStep | undefined,
			});
		});
		return reviewSettingsView(locals, userId);
	},
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
