/**
 * The user's auto-approval settings (ADR 0109), shared by the code panel's routes and
 * `/api/v3/agents/auto-approval`: the settings of the session's user only, never another's; saving
 * is never gated on the standard-case test. Auto has one policy (`autoPolicy`); what a user sets is
 * the approval model, its threshold and policy text, and how new sessions begin.
 */
import type { ObjectId } from "mongodb";
import {
	approvalModelOn,
	autoPermissionsEnabled,
	getDeploymentReviewEnabled,
	getUserReviewSettings,
	normalize,
	saveUserReviewSettings,
	SettingsInvalid,
	type ReviewSettingsChange,
	type ReviewTester,
} from "#lib/server/agentReview.ts";
import { probeDecisionModels } from "#lib/server/agentReviewModels.ts";
import { logger } from "#lib/server/logger.ts";
import { serializedFor } from "#lib/server/code/relay/limits.ts";
import { reviewFrameView } from "#lib/server/review/frame.ts";
import { resendAutoMap } from "#lib/server/review/resend.ts";
import { visibleModels, webModels } from "#lib/server/visibleModels.ts";
import { autoPolicy, type AgentReviewSettings } from "#lib/types/AgentReview.ts";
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
			// Nothing to choose, and answered because installed apps read it: who answers each kind of
			// request now.
			perClass: autoPolicy(await approvalModelOn(userId)),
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

/** A decision model the gateway does not offer is refused; an unreachable gateway refuses none. */
async function checkDecisionModel(locals: App.Locals, modelId: string): Promise<void> {
	const probe = await probeDecisionModels(locals.token);
	if (probe.reachable && !probe.models.includes(modelId)) {
		refuse(400, "invalid_request", `${modelId} is not a decision model you can use.`);
	}
}

/**
 * The model must be one this user's catalogue shows. An unchanged stored value is not asked
 * again, so a model that has since left the catalogue does not block saving other settings.
 */
async function checkSessionModel(
	locals: App.Locals,
	userId: ObjectId,
	wanted: string | null | undefined
): Promise<void> {
	if (!wanted) return;
	const stored = (await getUserReviewSettings(userId)).sessionStartModel;
	if (wanted === stored) return;
	const offered = await sessionModels(locals, visibleModels);
	if (!offered.some((model) => model.id === wanted)) {
		refuse(400, "invalid_request", `${wanted} is not a model you can use.`);
	}
}

/**
 * Check, store and apply what the user changes; what is not sent stays. Only the model, its
 * threshold and policy text, the two "New coding sessions" fields and an older client's `enabled`
 * count: anything else is not read.
 * A model is checked when it is a new one.
 */
export async function changeReviewSettings(
	locals: App.Locals,
	userId: ObjectId,
	sent: ReviewSettingsChange
): Promise<void> {
	const given = Object.fromEntries(
		Object.entries(sent).filter(([, value]) => value !== undefined)
	) as ReviewSettingsChange;
	if (given.decisionModelId && given.enabled !== false) {
		const before = await getUserReviewSettings(userId);
		if (given.decisionModelId !== before.decisionModelId) {
			await checkDecisionModel(locals, given.decisionModelId);
		}
	}
	await checkSessionModel(locals, userId, given.sessionStartModel);
	// One save of a user's at a time, so that each reads what the last left.
	const saved = await serializedFor(`review-settings:${userId.toHexString()}`, async () => {
		try {
			return await saveUserReviewSettings(userId, given);
		} catch (err) {
			if (err instanceof SettingsInvalid) refuse(400, "invalid_request", err.message);
			throw err;
		}
	});
	// The policy that follows reaches the user's sessions that are on Auto now (best effort, never
	// fails the save). Outside the queue above, so that no save waits on a computer while holding it.
	await resendAutoMap(userId);
	// Who and what changed, never the text.
	logger.info(
		{ user: String(userId), model: saved.decisionModelId, threshold: saved.threshold },
		"agent_review_user_settings_changed"
	);
}

/**
 * The standard cases against a model, with the threshold and policy text sent, or the user's saved
 * ones where not sent, and the caller's own token. It records nothing.
 */
export async function testReviewer(
	run: ReviewTester,
	userId: ObjectId,
	candidate: { decisionModelId: string } & Partial<
		Pick<AgentReviewSettings, "threshold" | "instructions">
	>,
	token: string | undefined
) {
	const saved = await getUserReviewSettings(userId);
	const { threshold, instructions } = normalize({
		threshold: candidate.threshold ?? saved.threshold,
		instructions: candidate.instructions ?? saved.instructions,
	});
	return run({ decisionModelId: candidate.decisionModelId, threshold, instructions, token });
}
