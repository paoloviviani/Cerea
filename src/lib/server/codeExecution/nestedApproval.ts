import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { MessageElicitationUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import {
	TOOL_APPROVAL_CONVERSATION,
	TOOL_APPROVAL_SCOPE_FIELD,
	openToolApprovalPrompt,
} from "#lib/server/textGeneration/builtinTools/toolApproval.ts";
import { SCHEDULE_TOOL_NAME } from "#lib/server/textGeneration/builtinTools/scheduleTool.ts";
import type {
	BuiltinToolContext,
	NestedApprovalDecision,
	NestedApprovalTarget,
} from "#lib/server/textGeneration/builtinTools/types.ts";
import { codePausedWaitMs } from "./deadlines";
import { MAX_RUN_WAIT_MS } from "./toolBridge";

/** How often the waiting run looks at its card's row. */
const POLL_MS = 400;

export const NO_ANSWER_REASON =
	"The person did not answer the approval card in time, so the call was not made. Do not retry it; stop, or carry on without it.";
export const DECLINED_REASON =
	"The person declined this call. Do not retry it: handle the refusal in your code, or stop.";
export const CARD_FAILED_REASON = "The approval card could not be shown, so the call was not made.";

/**
 * A call a code run makes that needs the person's approval (ADR 0141, option b): opens the same
 * approval card a direct call would, naming the code run as the caller, and holds the run on it.
 * The turn is not parked: the run is live in its sandbox and this function is what it waits in. The
 * answer is read from the card's row, so it may be given on another process or another device.
 *
 * - Allow: the call runs and the script goes on. "For the conversation" is recorded as for any
 *   direct call, and applies to the run's later calls too.
 * - Decline, no answer in time, or the run ended: the call is refused with a message the script
 *   gets as an exception. The prompt is closed, so a late click cannot run anything.
 */
export async function askNestedApproval(options: {
	ctx: BuiltinToolContext;
	executionId: string;
	target: NestedApprovalTarget;
	signal: AbortSignal;
	/** Test hooks. */
	timeoutMs?: number;
	pollMs?: number;
}): Promise<NestedApprovalDecision> {
	const { ctx, executionId, target, signal } = options;
	const sink = ctx.elicitationSink;
	if (!sink || !ctx.messageId || !ctx.conversationId) {
		return { allow: false, reason: CARD_FAILED_REASON };
	}
	const opened = await openToolApprovalPrompt({
		sink,
		toolUuid: target.toolUuid,
		toolCallId: ctx.toolCallId,
		messageId: ctx.messageId,
		tool: target.tool,
		args: target.args,
		...(target.mcp ? { mcp: target.mcp } : {}),
		queue: [],
		codeRun: { executionId },
		userId: ctx.userId,
		sessionId: ctx.sessionId,
	});
	if (!opened.opened || !opened.elicitationId) {
		logger.warn({ reason: opened.reason }, "[code-mode] the approval card could not be shown");
		return { allow: false, reason: CARD_FAILED_REASON };
	}
	const elicitationId = opened.elicitationId;
	const conversationId = ctx.conversationId;
	const deadline =
		Date.now() + (options.timeoutMs ?? Math.min(codePausedWaitMs(), MAX_RUN_WAIT_MS));
	const settle = (action: "accept" | "decline", resolution: "user" | "expired" | "aborted") =>
		sink.emit({
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Resolved,
			elicitationId,
			action,
			resolution,
		});

	for (;;) {
		const row = await collections.mcpElicitations.findOne({ elicitationId, conversationId });
		if (row && row.status !== "pending") {
			await collections.mcpElicitations
				.updateOne({ elicitationId, conversationId }, { $set: { consumedAt: new Date() } })
				.catch(() => undefined);
			if (row.action !== "accept") {
				settle("decline", "user");
				return { allow: false, reason: DECLINED_REASON };
			}
			settle("accept", "user");
			// A schedule is confirmed one at a time: no click grants the next.
			const forConversation =
				target.tool !== SCHEDULE_TOOL_NAME &&
				row.content?.[TOOL_APPROVAL_SCOPE_FIELD] === TOOL_APPROVAL_CONVERSATION;
			if (forConversation) {
				await collections.conversations
					.updateOne({ _id: conversationId }, { $addToSet: { approvedTools: target.tool } })
					.catch((err) => logger.warn({ err }, "[code-mode] could not record the grant"));
			}
			return { allow: true, ...(forConversation ? { forConversation: true } : {}) };
		}
		// The card's own expiry counts too: past it the click is refused, so waiting on is pointless.
		const limit = Math.min(deadline, row?.expiresAt?.getTime() ?? Infinity);
		if (!row || signal.aborted || Date.now() >= limit) {
			// Closed by compare-and-set, so an answer that lands in the same instant wins or loses once.
			const closed = await collections.mcpElicitations.updateOne(
				{ elicitationId, conversationId, status: "pending" },
				{
					$set: {
						status: "resolved",
						action: "decline",
						resolvedAt: new Date(),
						consumedAt: new Date(),
						updatedAt: new Date(),
					},
				}
			);
			if (closed.matchedCount === 0 && row) continue; // answered just now: read it
			settle("decline", signal.aborted ? "aborted" : "expired");
			return { allow: false, reason: signal.aborted ? DECLINED_REASON : NO_ANSWER_REASON };
		}
		await sleepUnlessAborted(options.pollMs ?? POLL_MS, signal);
	}
}

/** Waits `ms`, or less if the run ends: the loop then closes the prompt at once, not a poll later. */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}
