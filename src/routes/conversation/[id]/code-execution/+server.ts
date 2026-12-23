import type { RequestHandler } from "./$types";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { markStoredRefs } from "#lib/server/execution/deliverables.ts";
import { findCodeRun, recordClientRun } from "#lib/server/codeExecution/answer.ts";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { outcomeFieldsSchema } from "#lib/utils/execution/outcomeSchema.ts";

const bodySchema = z.object({
	executionId: z.string().uuid(),
	outcome: outcomeFieldsSchema.extend({
		// Every file the run produced, named by the sha256 the browser computed, whether or not its
		// upload (see `code-execution/output/+server.ts`) succeeded: the server marks which ones are
		// really stored, so a failed save is recorded as such instead of leaving no trace.
		fileRefs: z
			.array(
				z.object({
					name: z.string().min(1).max(512),
					size: z.number().int().nonnegative(),
					sha256: z.string().regex(/^[0-9a-f]{64}$/),
					uploaded: z.boolean().optional(),
				})
			)
			.max(200)
			.optional(),
	}),
});

/**
 * The browser posts the outcome of the code it ran in its own sandbox here.
 * Separate from the generation stream for the same reason answering an
 * elicitation is: by now no run is holding the turn at all, and the pod that
 * parked it need not be this one. Recording the outcome follows the wake
 * pattern (see wakeParkedCallEarly): the deadline move makes the resume
 * durable, and the ordinary sweep claim decides which pod resumes.
 */
export const POST: RequestHandler = async ({ params, locals, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");

	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(params.id);

	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conversation) error(404, "Conversation not found");

	const parsed = bodySchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid code execution outcome");

	// A run on the server sandbox is answered by the server alone: a page that also ran the same
	// code (a fence, an artifact) must not be able to settle it with its own output.
	const park = await findCodeRun(conversationId, parsed.data.executionId);
	if (park?.runner === "server") error(409, "This run belongs to the server sandbox.");

	const { fileRefs: claimed, ...rest } = parsed.data.outcome;
	const fileRefs = claimed?.length ? await markStoredRefs(conversationId, claimed) : undefined;
	const result = await recordClientRun({
		executionId: parsed.data.executionId,
		conversationId,
		outcome: {
			...rest,
			...(fileRefs?.length ? { fileRefs } : {}),
		},
	});

	if (!result.ok) error(result.status, result.error);

	// A parked call resumes on a fresh run; the sweep that continues it runs to
	// completion, so it is never awaited here.
	return json({ ok: true, resume: result.resume, messageId: result.messageId });
};
