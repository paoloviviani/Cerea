/**
 * The user's auto-approval settings (ADR 0109), shared by the code panel's routes and
 * `/api/v3/agents/auto-approval`: the settings of the session's user only, never another's; saving
 * is never gated on the standard-case test.
 */
import type { ObjectId } from "mongodb";
import {
	autoPermissionsEnabled,
	getDeploymentReviewEnabled,
	getUserReviewSettings,
	normalize,
	saveUserReviewSettings,
	SettingsInvalid,
	type ReviewTester,
} from "#lib/server/agentReview.ts";
import { probeDecisionModels } from "#lib/server/agentReviewModels.ts";
import { logger } from "#lib/server/logger.ts";
import { reviewFrameView } from "#lib/server/review/frame.ts";
import { resendAutoMap } from "#lib/server/review/resend.ts";
import { visibleModels, webModels } from "#lib/server/visibleModels.ts";
import type { AgentReviewSettings } from "#lib/types/AgentReview.ts";
import { refuse } from "./refusal.ts";

/** The models this user's catalogue shows, for the "Model" default of new coding sessions. */
async function sessionModels(
	locals: App.Locals,
	list: typeof visibleModels = webModels
): Promise<{ id: string; name: string }[]> {
	try {
		return (await list(locals)).map((model) => ({
			id: model.id,
			name: model.displayName || model.name || model.id,
		}));
	} catch {
		return [];
	}
}

export async function reviewSettingsView(locals: App.Locals, userId: ObjectId) {
	const token = locals.token;
	const settings = await getUserReviewSettings(userId);
	const probe = await probeDecisionModels(token);
	return {
		settings: {
			enabled: settings.enabled,
			decisionModelId: settings.decisionModelId,
			threshold: settings.threshold,
			instructions: settings.instructions,
			perClass: settings.perClass,
			sessionStartStep: settings.sessionStartStep,
			sessionStartModel: settings.sessionStartModel,
		},
		/** What "Model" under "New coding sessions" may be set to. */
		sessionModels: await sessionModels(locals),
		/** The fixed prompt around the user's policy and the default policy text, from the server's own constants. */
		frame: reviewFrameView(),
		/** The administrator's switch: while off, Auto has no reviewer whatever is set here. */
		deploymentEnabled: await getDeploymentReviewEnabled(),
		killSwitchOn: !autoPermissionsEnabled(),
		decisionModels: probe.models,
		catalogue: probe.configured
			? probe.reachable
				? ("ok" as const)
				: ("unreachable" as const)
			: ("no_gateway" as const),
	};
}

/** Check, store and apply what the user saves. */
export async function saveReviewSettings(
	locals: App.Locals,
	userId: ObjectId,
	input: Parameters<typeof saveUserReviewSettings>[1] & { decisionModelId: string | null }
): Promise<void> {
	if (input.decisionModelId) {
		const probe = await probeDecisionModels(locals.token);
		if (probe.reachable && !probe.models.includes(input.decisionModelId)) {
			refuse(
				400,
				"invalid_request",
				`${input.decisionModelId} is not a decision model you can use.`
			);
		}
	}
	// The model must be one this user's catalogue shows. An unchanged stored value is not asked
	// again, so a model that has since left the catalogue does not block saving other settings.
	const wantedModel = input.sessionStartModel;
	if (wantedModel) {
		const stored = (await getUserReviewSettings(userId)).sessionStartModel;
		if (wantedModel !== stored) {
			const offered = await sessionModels(locals, visibleModels);
			if (!offered.some((model) => model.id === wantedModel)) {
				refuse(400, "invalid_request", `${wantedModel} is not a model you can use.`);
			}
		}
	}
	try {
		await saveUserReviewSettings(userId, input);
	} catch (err) {
		if (err instanceof SettingsInvalid) refuse(400, "invalid_request", err.message);
		throw err;
	}
	// The new rows reach the user's sessions that are on Auto now (best effort, never fails the save).
	await resendAutoMap(userId);
	// Who and what changed, never the text.
	logger.info(
		{
			user: String(userId),
			enabled: input.enabled,
			model: input.decisionModelId,
			threshold: input.threshold,
		},
		"agent_review_user_settings_changed"
	);
}

/** The standard cases against a candidate, with the caller's own token. It records nothing. */
export function testReviewer(
	run: ReviewTester,
	candidate: Pick<AgentReviewSettings, "threshold" | "instructions"> & { decisionModelId: string },
	token: string | undefined
) {
	const checked = normalize({ ...candidate, instructions: candidate.instructions.trim() });
	return run({
		decisionModelId: candidate.decisionModelId,
		threshold: checked.threshold,
		instructions: checked.instructions,
		token,
	});
}
