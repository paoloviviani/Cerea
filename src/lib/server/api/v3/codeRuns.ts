/** An app's answer to a code run, on the logic the web's answer route uses. */
import { createHash } from "node:crypto";
import type { z } from "zod";
import type { answerCodeRunEndpoint } from "#lib/api/v3/codeRuns.ts";
import { findCodeRun, recordClientRun } from "#lib/server/codeExecution/answer.ts";
import { storeDeliverable } from "#lib/server/execution/deliverables.ts";
import { confirmUploads, takeUploadBytes } from "#lib/server/uploads/userUploads.ts";
import type { ParkedCall, PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import { OUTPUT_ROOT } from "#lib/utils/execution/protocol.ts";
import { ownedConversationId } from "./owned.ts";
import { ApiProblem } from "./problem.ts";

type Answer = z.output<typeof answerCodeRunEndpoint.body>;

const answeredOtherwise = () =>
	new ApiProblem("already_answered", "This code run has another answer already.");
const notWaiting = () =>
	new ApiProblem("no_longer_waiting", "The reply is not waiting for this run any more.");

/** Why this run takes no answer, or undefined; a repeat of the recorded one is not refused. */
function refusal(run: ParkedCall, answerHash: string): ApiProblem | undefined {
	if (run.outcome) return run.answerHash === answerHash ? undefined : answeredOtherwise();
	return run.status === "waiting" ? undefined : notWaiting();
}

export async function answerCodeRun(
	locals: App.Locals,
	params: { id: string; executionId: string },
	body: Answer
): Promise<{ messageId: string }> {
	const conversationId = await ownedConversationId(locals, params.id);
	const { executionId } = params;
	const run = await findCodeRun(conversationId, executionId);
	if (!run) throw new ApiProblem("not_found", "There is no such code run.");
	if (run.runner === "server") {
		throw new ApiProblem("conflict", "This run belongs to the server sandbox.");
	}

	const { uploads, ...fields } = body;
	const answerHash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
	const userId = locals.user?._id;
	// Uploads belong to a signed-in user.
	if (uploads.length && !userId) {
		throw new ApiProblem("unauthenticated", "Sign in to send files.");
	}
	const claimKey = `code-run:${executionId}`;
	const done = async () => {
		// The first call may have stopped between recording the answer and keeping its uploads.
		if (userId && uploads.length) {
			await confirmUploads(userId, uploads, conversationId, claimKey);
		}
		return { messageId: run.messageId };
	};

	const refused = refusal(run, answerHash);
	if (refused) throw refused;
	if (run.outcome) return done();

	const taken =
		userId && uploads.length
			? await takeUploadBytes(userId, uploads, conversationId, claimKey)
			: undefined;
	let recorded = false;
	try {
		const fileRefs: PersistedDeliverableRef[] = [];
		for (const file of taken?.files ?? []) {
			const stored = await storeDeliverable({
				conversationId,
				userId,
				name: file.name,
				mime: file.mime,
				bytes: file.bytes,
				messageId: run.messageId,
			});
			// Over a limit: recorded as produced and not kept, as the web does.
			fileRefs.push(
				stored.ok
					? { ...stored.ref, uploaded: true }
					: {
							name: file.name,
							size: file.bytes.byteLength,
							sha256: createHash("sha256").update(file.bytes).digest("hex"),
							uploaded: false,
						}
			);
		}
		const result = await recordClientRun({
			conversationId,
			executionId,
			answerHash,
			outcome: {
				...fields,
				files: (taken?.files ?? []).map((file) => ({
					path: `${OUTPUT_ROOT}/${file.name}`,
					size: file.bytes.byteLength,
				})),
				...(fileRefs.length ? { fileRefs } : {}),
			},
		});
		if (!result.ok) {
			// Another call got there first: the same answer is a success all the same.
			const now = await findCodeRun(conversationId, executionId);
			if (!now || now.answerHash !== answerHash) {
				throw (now && refusal(now, answerHash)) ?? notWaiting();
			}
		}
		recorded = true;
		await taken?.confirm();
		return { messageId: run.messageId };
	} finally {
		if (!recorded) await taken?.release();
	}
}
