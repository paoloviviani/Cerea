/**
 * Resources -> Agents (ADR 0109): the caller's own auto-approval settings. The settings of the
 * session's user only, never another's; saving is never gated on the standard-case test.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { requireCodeAgents } from "#lib/server/codeDevices.ts";
import { logger } from "#lib/server/logger.ts";
import {
	autoPermissionsEnabled,
	getDeploymentReviewEnabled,
	getUserReviewSettings,
	saveUserReviewSettings,
	SettingsInvalid,
} from "#lib/server/agentReview.ts";
import { probeDecisionModels } from "#lib/server/agentReviewModels.ts";
import { reviewFrameView } from "#lib/server/review/frame.ts";
import { resendAutoMap } from "#lib/server/review/resend.ts";
import { visibleModels, webModels } from "#lib/server/visibleModels.ts";
import { PERMISSION_CLASSES, PERMISSION_STEPS } from "#lib/types/machineProtocol.ts";
import type { PermissionStep } from "#lib/types/machineProtocol.ts";
import { INSTRUCTIONS_MAX } from "#lib/types/AgentReview.ts";

const body = z.object({
	enabled: z.boolean(),
	decisionModelId: z.string().trim().max(200).nullable(),
	threshold: z.number(),
	instructions: z.string().max(INSTRUCTIONS_MAX + 200),
	sessionStartStep: z.enum(PERMISSION_STEPS as [string, ...string[]]).nullish(),
	/** A model id from the user's catalogue; null is the computer's default; absent keeps the stored one. */
	sessionStartModel: z.string().trim().min(1).max(200).nullish(),
	perClass: z
		.partialRecord(z.enum(PERMISSION_CLASSES), z.enum(["run", "reviewer", "you", "rules"]))
		.optional(),
});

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

async function view(locals: App.Locals, userId: import("mongodb").ObjectId) {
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
		catalogue: probe.configured ? (probe.reachable ? "ok" : "unreachable") : "no_gateway",
	};
}

export const GET: RequestHandler = async ({ locals }) => {
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	return json(await view(locals, locals.user._id));
};

export const PUT: RequestHandler = async ({ locals, request }) => {
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success)
		error(400, "Send your reviewer settings: " + parsed.error.issues[0]?.message);
	if (parsed.data.decisionModelId) {
		const probe = await probeDecisionModels(locals.token);
		if (probe.reachable && !probe.models.includes(parsed.data.decisionModelId)) {
			error(400, `${parsed.data.decisionModelId} is not a decision model you can use.`);
		}
	}
	// The model must be one this user's catalogue shows. An unchanged stored value is not asked
	// again, so a model that has since left the catalogue does not block saving other settings.
	const wantedModel = parsed.data.sessionStartModel;
	if (wantedModel) {
		const stored = (await getUserReviewSettings(locals.user._id)).sessionStartModel;
		if (wantedModel !== stored) {
			const offered = await sessionModels(locals, visibleModels);
			if (!offered.some((model) => model.id === wantedModel)) {
				error(400, `${wantedModel} is not a model you can use.`);
			}
		}
	}
	try {
		await saveUserReviewSettings(locals.user._id, {
			...parsed.data,
			sessionStartStep: (parsed.data.sessionStartStep ?? undefined) as PermissionStep | undefined,
			sessionStartModel: parsed.data.sessionStartModel,
		});
	} catch (err) {
		if (err instanceof SettingsInvalid) error(400, err.message);
		throw err;
	}
	// The new rows reach the user's sessions that are on Auto now (best effort, never fails the save).
	await resendAutoMap(locals.user._id);
	// Who and what changed, never the text.
	logger.info(
		{
			user: String(locals.user._id),
			enabled: parsed.data.enabled,
			model: parsed.data.decisionModelId,
			threshold: parsed.data.threshold,
		},
		"agent_review_user_settings_changed"
	);
	return json(await view(locals, locals.user._id));
};
