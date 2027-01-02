/**
 * Resources -> Agents (ADR 0109): the caller's own auto-approval settings. The settings of the
 * session's user only, never another's; saving is never gated on the standard-case test.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { requireCodeAgents } from "#lib/server/codeDevices.ts";
import { changeReviewSettings, reviewSettingsView } from "#lib/server/code/panel/autoApproval.ts";
import { PERMISSION_STEPS } from "#lib/types/machineProtocol.ts";
import type { PermissionStep } from "#lib/types/machineProtocol.ts";
import { INSTRUCTIONS_MAX } from "#lib/types/AgentReview.ts";

/** What an older page or client also sends (choices per kind) is not read, whatever it holds. */
const body = z.object({
	enabled: z.boolean().optional(),
	decisionModelId: z.string().trim().max(200).nullable().optional(),
	threshold: z.number().optional(),
	instructions: z
		.string()
		.max(INSTRUCTIONS_MAX + 200)
		.optional(),
	sessionStartStep: z.enum(PERMISSION_STEPS as [string, ...string[]]).nullish(),
	/** A model id from the user's catalogue; null is the computer's default; absent keeps the stored one. */
	sessionStartModel: z.string().trim().min(1).max(200).nullish(),
});

export const GET: RequestHandler = async ({ locals }) => {
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	return json(await reviewSettingsView(locals, locals.user._id));
};

export const PUT: RequestHandler = async ({ locals, request }) => {
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success)
		error(400, "Send your approval model settings: " + parsed.error.issues[0]?.message);
	await changeReviewSettings(locals, locals.user._id, {
		...parsed.data,
		sessionStartStep: (parsed.data.sessionStartStep ?? undefined) as PermissionStep | undefined,
	});
	return json(await reviewSettingsView(locals, locals.user._id));
};
