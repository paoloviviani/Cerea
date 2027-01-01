/**
 * "Test on the standard cases" (ADR 0109): runs the trial cases against a model, threshold and
 * policy text (the user's saved ones where not sent) with the caller's own token, and shows the
 * result. It records nothing and gates nothing: a failing report never stops a save.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { requireCodeAgents } from "#lib/server/codeDevices.ts";
import { reviewTester } from "#lib/server/agentReview.ts";
import { testReviewer } from "#lib/server/code/panel/autoApproval.ts";
import { INSTRUCTIONS_MAX, THRESHOLD_MAX, THRESHOLD_MIN } from "#lib/types/AgentReview.ts";

const body = z.object({
	decisionModelId: z.string().trim().min(1).max(200),
	threshold: z.number().min(THRESHOLD_MIN).max(THRESHOLD_MAX).optional(),
	instructions: z.string().max(INSTRUCTIONS_MAX).optional(),
});

export const POST: RequestHandler = async ({ locals, request }) => {
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	const run = reviewTester();
	if (!run) error(501, "The standard-case test is not available here.");
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Send { decisionModelId, threshold?, instructions? }.");
	return json(await testReviewer(run, locals.user._id, parsed.data, locals.token));
};
