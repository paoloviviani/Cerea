/**
 * What the web's answer route and the public API's do with a code run a client was asked for:
 * record the outcome, note which branch made its files, and wake the parked turn.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { noteRunProducer } from "#lib/server/execution/deliverables.ts";
import {
	submitCodeExecutionResult,
	type CodeExecutionSubmitResult,
} from "#lib/server/generation/codeExecution.ts";
import { sweepParkedCalls } from "#lib/server/generation/parkedSweeper.ts";
import { logger } from "#lib/server/logger.ts";
import type { CodeExecutionOutcome, ParkedCall } from "#lib/types/ParkedCall.ts";

/** The conversation's `code` call of this id, or null. */
export function findCodeRun(
	conversationId: ObjectId,
	executionId: string
): Promise<ParkedCall | null> {
	return collections.parkedCalls.findOne({
		parkedCallId: executionId,
		conversationId,
		kind: "code",
	});
}

export async function recordClientRun(args: {
	conversationId: ObjectId;
	executionId: string;
	outcome: CodeExecutionOutcome;
	answerHash?: string;
}): Promise<CodeExecutionSubmitResult> {
	const result = await submitCodeExecutionResult(args);
	if (!result.ok) return result;

	// The files this run made belong to the message that parked: they count on its branch.
	const stored = args.outcome.fileRefs?.filter((ref) => ref.uploaded) ?? [];
	if (result.messageId && stored.length) {
		await noteRunProducer(args.conversationId, stored, result.messageId).catch((err) =>
			logger.error({ err }, "[execute_code] noting the run's producer failed")
		);
	}

	// Not awaited: the sweep runs the resumed turn to completion — minutes of
	// work, not a request's worth. The deadline move above is what makes the
	// wake durable; this only spares the person the sweep interval (same as the
	// early-wake endpoint for timers).
	void sweepParkedCalls().catch((err) =>
		logger.error({ err }, "[execute_code] the sweep kicked by the outcome post failed")
	);
	return result;
}
