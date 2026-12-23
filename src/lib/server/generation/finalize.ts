import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { ringTurnState } from "#lib/server/bus/channels.ts";
import { recordInterruptedCalls } from "#lib/server/textGeneration/utils/interruptedCalls.ts";

export interface ActiveRun {
	conversationId: ObjectId;
	messageId: string;
}

// This pod's in-flight runs, so a graceful shutdown can finalize them at once
// instead of leaving each to the reaper's ~90s sweep.
const activeRuns = new Map<string, ActiveRun>();

export function registerActiveRun(generationId: string, run: ActiveRun): void {
	activeRuns.set(generationId, run);
}

export function unregisterActiveRun(generationId: string): void {
	activeRuns.delete(generationId);
}

// The message flag — not just the generation status — is what every existing reader
// treats as terminal, so both must move together. Flip the generation first, guarded on
// `status: "running"`, so only one caller (a reaper on any pod, or the owner's shutdown)
// wins the claim; mark the message only on that win.
export async function markGenerationInterrupted(
	generationId: string,
	run: ActiveRun,
	reason = "the server running the turn stopped responding (a restart or a crash)"
): Promise<void> {
	const now = new Date();
	const claim = await collections.generations.updateOne(
		{ generationId, status: "running" },
		{ $set: { status: "interrupted", endedAt: now, updatedAt: now } }
	);
	// Lost the claim: the run completed or errored elsewhere first. Marking the message now
	// would flag a finished answer as stopped, so leave it untouched.
	if (claim.matchedCount === 0) return;
	// Ring once the conversation is marked too, so a tail or feed that wakes reads the final state.
	try {
		await collections.conversations.updateOne(
			{
				_id: run.conversationId,
				"messages.id": run.messageId,
				"messages.interrupted": { $ne: true },
			},
			{ $set: { "messages.$.interrupted": true, "messages.$.updatedAt": now, updatedAt: now } }
		);
		// A tool call that was running died with the run: record why, so the next turn does not read a
		// bare "interrupted" and the log names the conversation and the reason.
		try {
			const conv = await collections.conversations.findOne(
				{ _id: run.conversationId, "messages.id": run.messageId },
				{ projection: { "messages.$": 1 } }
			);
			const cut = recordInterruptedCalls(conv?.messages?.[0]?.updates ?? [], reason, {
				conversationId: run.conversationId.toString(),
				where: "generation finalizer",
			});
			if (cut.length > 0) {
				await collections.conversations.updateOne(
					{ _id: run.conversationId, "messages.id": run.messageId },
					{ $push: { "messages.$.updates": { $each: cut } } } as never
				);
			}
		} catch (err) {
			logger.error({ err, generationId }, "[generation] failed to record cut tool calls");
		}
		// Nothing is left to poll these, so leaving them pending invites an answer into the void.
		// Scoped by conversation as well: `generationId` is client-chosen, so on its own it would
		// let a caller close a prompt belonging to a chat this run has nothing to do with.
		await collections.mcpElicitations
			.updateMany(
				{ generationId, conversationId: run.conversationId, status: "pending" },
				{
					$set: {
						status: "resolved",
						action: "cancel",
						resolvedAt: now,
						// Never applied: unconsumed, it would be backfilled as a refusal.
						consumedAt: now,
						stopped: true,
						updatedAt: now,
					},
				}
			)
			.catch((err) =>
				logger.error({ err, generationId }, "[generation] failed to close pending elicitations")
			);
	} finally {
		ringTurnState(run.conversationId, run.messageId);
	}
}

export async function finalizeActiveRunsOnExit(): Promise<void> {
	const runs = [...activeRuns.entries()];
	if (runs.length === 0) return;
	logger.info({ count: runs.length }, "[generation] finalizing in-flight runs on shutdown");
	await Promise.all(
		runs.map(([generationId, run]) =>
			markGenerationInterrupted(
				generationId,
				run,
				"the server was shutting down (a restart or an update) while the call ran"
			).catch((err) =>
				logger.error({ err, generationId }, "[generation] failed to finalize run on shutdown")
			)
		)
	);
}
