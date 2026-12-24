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
import { serializedFor } from "#lib/server/code/relay/limits.ts";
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

type Settings = Parameters<typeof saveUserReviewSettings>[1] & {
	decisionModelId: string | null;
};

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

/** Store and apply. One save of a user's at a time, so that `settings` reads what the last left. */
async function store(userId: ObjectId, settings: () => Promise<Settings>): Promise<void> {
	const saved = await serializedFor(`review-settings:${userId.toHexString()}`, async () => {
		const input = await settings();
		try {
			await saveUserReviewSettings(userId, input);
		} catch (err) {
			if (err instanceof SettingsInvalid) refuse(400, "invalid_request", err.message);
			throw err;
		}
		return input;
	});
	// The new rows reach the user's sessions that are on Auto now (best effort, never fails the save).
	// One resend of a user's at a time, so that an older one never arrives after a newer one; its
	// own queue, so that no save waits on a computer while holding the other.
	await serializedFor(`review-resend:${userId.toHexString()}`, () => resendAutoMap(userId));
	// Who and what changed, never the text.
	logger.info(
		{
			user: String(userId),
			enabled: saved.enabled,
			model: saved.decisionModelId,
			threshold: saved.threshold,
		},
		"agent_review_user_settings_changed"
	);
}

/** Check, store and apply what the user saves. */
export async function saveReviewSettings(
	locals: App.Locals,
	userId: ObjectId,
	input: Settings
): Promise<void> {
	if (input.decisionModelId) await checkDecisionModel(locals, input.decisionModelId);
	await checkSessionModel(locals, userId, input.sessionStartModel);
	await store(userId, async () => input);
}

/**
 * Change the settings sent; the rest stay as they are when saving, not as they were before the
 * gateway was asked. A model is checked when it is a new one, and when the reviewer is turned on:
 * then the one it will use.
 */
export async function changeReviewSettings(
	locals: App.Locals,
	userId: ObjectId,
	sent: Partial<Omit<Settings, "perClass">> & {
		perClass?: Partial<AgentReviewSettings["perClass"]>;
	}
): Promise<void> {
	const given = Object.fromEntries(
		Object.entries(sent).filter(([, value]) => value !== undefined)
	) as typeof sent;
	if (given.enabled === true || given.decisionModelId) {
		const before = await getUserReviewSettings(userId);
		const turningOn = given.enabled === true && !before.enabled;
		const model =
			given.decisionModelId !== undefined ? given.decisionModelId : before.decisionModelId;
		if (model && (turningOn || model !== before.decisionModelId)) {
			await checkDecisionModel(locals, model);
		}
	}
	await checkSessionModel(locals, userId, given.sessionStartModel);
	await store(userId, async () => {
		const stored = await getUserReviewSettings(userId);
		return {
			enabled: stored.enabled,
			decisionModelId: stored.decisionModelId,
			threshold: stored.threshold,
			instructions: stored.instructions,
			maxPerHourPerMachine: stored.maxPerHourPerMachine,
			...given,
			perClass: { ...stored.perClass, ...given.perClass },
		};
	});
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
