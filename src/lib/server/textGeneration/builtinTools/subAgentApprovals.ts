import { userIdOfOwner, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { keepAlive } from "#lib/server/jobs/index.ts";
import { turnAwaitingInput } from "#lib/server/generation/turnState.ts";
import {
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageSubAgentUpdate,
	type MessageUpdate,
	type SubAgentStatus,
} from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import type { PausedCard, PausedNestedRun, SubAgentRun } from "#lib/types/SubAgentRun.ts";
import type { BuiltinTool, BuiltinToolContext } from "./types";
import { isNestedAgentTool, type SubAgentCallAsk } from "./nestedAgent";
import { openToolApprovalPrompt } from "./toolApproval";

/**
 * A sub-agent that meets a call the person has to approve does not give up on it (ADR 0147): it
 * pauses. Its loop is written to `subAgentRuns` (the thread, the round, what it has spent, the call
 * it asks about), the approval card opens in the parent turn, which parks like for any other
 * approval, and the run carries on when the turn resumes with the answer. Nothing is held in
 * memory, so the answer may come hours later and be served by another process.
 *
 * The three pieces here: pausing (`pauseSubAgent`), recording the answer (`decideSubAgentRun`) and
 * carrying on (`resumeAnsweredSubAgents`, called by the turn that resumes). `stopSubAgentRuns`
 * closes what a Stop leaves behind.
 */

/** A paused loop is kept whole; one this large is refused as before rather than stored. */
const MAX_PAUSED_BYTES = 8 * 1024 * 1024;
/**
 * A run claimed to be resumed whose process died is claimable again after this long. Shorter than
 * the parked row's lease (`parkedSweeper.ts`, five minutes) by more than one renewal: the turn that
 * is resumed after a restart must find its helpers claimable, or it would go on without them.
 */
export const CLAIM_LEASE_MS = 3 * 60_000;
const CLAIM_RENEW_MS = 60_000;

export interface PauseInput {
	ctx: BuiltinToolContext;
	tool: "delegate" | "research";
	params: SubAgentRun["params"];
	paused: PausedNestedRun;
	ask: SubAgentCallAsk;
	card: {
		waiting(): void;
		running(): void;
		snapshot(): PausedCard;
	};
}

/**
 * Keep the paused loop and open the ask. True when the run is now waiting on the person; false when
 * it could not be (the loop is too large, the database or the card failed), in which case nothing
 * was left behind and the caller refuses the call as it would without a relay.
 */
export async function pauseSubAgent({
	ctx,
	tool,
	params,
	paused,
	ask,
	card,
}: PauseInput): Promise<boolean> {
	const sink = ctx.elicitationSink;
	if (!sink || !ctx.conversationId || !ctx.messageId) return false;
	// Stopped: there is nobody to ask any more.
	if (ctx.abortSignal?.aborted) return false;
	try {
		if (JSON.stringify(paused).length > MAX_PAUSED_BYTES) return false;
	} catch {
		return false;
	}

	const runId = randomUUID();
	const now = new Date();
	card.waiting();
	const row: SubAgentRun = {
		_id: new ObjectId(),
		runId,
		conversationId: ctx.conversationId,
		messageId: ctx.messageId,
		...(ctx.generationId ? { generationId: ctx.generationId } : {}),
		...(ctx.userId ? { userId: await writeOwnerKey(ctx.userId) } : {}),
		...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
		toolUuid: ctx.uuid,
		toolCallId: ctx.toolCallId,
		tool,
		params,
		status: "waiting",
		ask: { tool: ask.tool, args: ask.args, mcp: ask.mcp },
		paused,
		card: card.snapshot(),
		createdAt: now,
		updatedAt: now,
	};
	try {
		await collections.subAgentRuns.insertOne(row);
	} catch (err) {
		logger.error({ err }, "[sub-agent] could not keep the paused run");
		card.running();
		return false;
	}

	const opened = await openToolApprovalPrompt({
		sink,
		toolUuid: ctx.uuid,
		toolCallId: ctx.toolCallId,
		messageId: ctx.messageId,
		tool: ask.tool,
		args: ask.args,
		mcp: ask.mcp,
		queue: [],
		subAgent: { runId, kind: tool, title: params.title },
		userId: ctx.userId,
		sessionId: ctx.sessionId,
		signal: ctx.abortSignal,
	});
	if (!opened.opened) {
		logger.warn({ reason: opened.reason }, "[sub-agent] the approval could not be shown");
		await collections.subAgentRuns.deleteOne({ runId }).catch(() => undefined);
		card.running();
		return false;
	}
	if (opened.elicitationId) {
		await collections.subAgentRuns
			.updateOne({ runId }, { $set: { elicitationId: opened.elicitationId } })
			.catch((err) => logger.warn({ err }, "[sub-agent] could not note the open ask"));
	}
	sink.emit(
		await turnAwaitingInput({
			conversationId: ctx.conversationId,
			messageId: ctx.messageId,
			producerId: ctx.generationId ?? "",
			...(ctx.userId ? { userId: ctx.userId } : {}),
			...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
		})
	);
	return true;
}

/**
 * The person answered the ask a paused run waits on: record it, so the run carries on when the turn
 * resumes. Idempotent, and a run already decided or finished is left as it is.
 */
export async function decideSubAgentRun(runId: string, allow: boolean): Promise<void> {
	await collections.subAgentRuns.updateOne(
		{ runId, status: "waiting" },
		{ $set: { status: "answered", decision: { allow }, updatedAt: new Date() } }
	);
}

/** A queued ask that was opened in its own right now: noted on the run. */
export async function noteOpenAsk(runId: string, elicitationId: string): Promise<void> {
	await collections.subAgentRuns.updateOne(
		{ runId, status: "waiting" },
		{ $set: { elicitationId, updatedAt: new Date() } }
	);
}

/** Runs of this turn that are still to carry on (decided, or being resumed by a process that died). */
export async function hasAnsweredSubAgentRuns(
	conversationId: ObjectId,
	messageId: string
): Promise<boolean> {
	return (
		(await collections.subAgentRuns.countDocuments({
			conversationId,
			messageId,
			status: { $in: ["answered", "running"] },
		})) > 0
	);
}

/** Runs of this turn paused on an ask that is still open or queued. */
export async function hasWaitingSubAgentRuns(
	conversationId: ObjectId,
	messageId: string
): Promise<boolean> {
	return (
		(await collections.subAgentRuns.countDocuments({
			conversationId,
			messageId,
			status: "waiting",
		})) > 0
	);
}

async function claimAnswered(conversationId: ObjectId, messageId: string): Promise<SubAgentRun[]> {
	const claimed: SubAgentRun[] = [];
	for (;;) {
		const now = new Date();
		const taken = await collections.subAgentRuns.findOneAndUpdate(
			{
				conversationId,
				messageId,
				$or: [
					{ status: "answered" },
					{ status: "running", takenAt: { $lt: new Date(now.getTime() - CLAIM_LEASE_MS) } },
				],
			},
			{ $set: { status: "running", takenAt: now, updatedAt: now } },
			{ returnDocument: "after", sort: { createdAt: 1 } }
		);
		const doc = taken ?? null;
		if (!doc) return claimed;
		claimed.push(doc);
	}
}

const toolError = (uuid: string, message: string): MessageUpdate => ({
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Error,
	uuid,
	message,
});

const cardUpdate = (run: SubAgentRun, status: SubAgentStatus): MessageSubAgentUpdate => ({
	type: MessageUpdateType.SubAgent,
	uuid: run.toolUuid,
	title: run.card.title,
	model: run.card.model,
	...(run.card.preset ? { preset: run.card.preset } : {}),
	status,
	steps: run.card.steps,
});

/**
 * Carry on every paused run of this turn that has its answer. Called by the turn that resumes, with
 * that turn's tools (it holds the request plumbing a run needs). Yields what the runs emit (their
 * cards, the parent call's result) as they work; a run that meets another call to approve pauses
 * again, which parks the turn once more. A run whose tool this turn no longer offers ends with an
 * error the model reads.
 */
export async function* resumeAnsweredSubAgents(input: {
	conversationId: ObjectId;
	messageId: string;
	generationId?: string;
	/** The session the turn now runs as: whoever answered, not necessarily who started the run. */
	sessionId?: string;
	tools: BuiltinTool[];
	abortSignal?: AbortSignal;
}): AsyncGenerator<MessageUpdate, void, undefined> {
	const runs = await claimAnswered(input.conversationId, input.messageId);
	if (runs.length === 0) return;

	const buffer: MessageUpdate[] = [];
	let wake: (() => void) | undefined;
	const push = (update: MessageUpdate) => {
		buffer.push(update);
		wake?.();
	};
	const sink = {
		conversationId: input.conversationId,
		...(input.generationId ? { generationId: input.generationId } : {}),
		emit: push,
	};

	const finished = Promise.all(
		runs.map(async (run) => {
			const tool = input.tools.find((t) => t.name === run.tool);
			// A run may work far longer than the claim lasts: keep it while it does.
			const stopRenewing = keepAlive(CLAIM_RENEW_MS, async () => {
				const { matchedCount } = await collections.subAgentRuns.updateOne(
					{ runId: run.runId, status: "running" },
					{ $set: { takenAt: new Date() } }
				);
				return matchedCount > 0;
			});
			try {
				if (!tool || !isNestedAgentTool(tool) || !tool.resumeRun) {
					push(
						toolError(run.toolUuid, `The helper could not carry on: ${run.tool} is not available.`)
					);
					push(cardUpdate(run, "failed"));
					return;
				}
				const accountId = run.userId ? await userIdOfOwner(run.userId) : null;
				const outcome = await tool.resumeRun(run, {
					uuid: run.toolUuid,
					toolCallId: run.toolCallId,
					conversationId: input.conversationId,
					messageId: input.messageId,
					...(input.generationId ? { generationId: input.generationId } : {}),
					...(accountId ? { userId: accountId } : {}),
					...((input.sessionId ?? run.sessionId)
						? { sessionId: input.sessionId ?? run.sessionId }
						: {}),
					elicitationSink: sink,
					abortSignal: input.abortSignal,
				});
				if ("awaitingInput" in outcome) return; // asked again: a new run row holds it
				if ("error" in outcome) {
					push(toolError(run.toolUuid, outcome.error));
					return;
				}
				push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Result,
					uuid: run.toolUuid,
					result: {
						status: ToolResultStatus.Success,
						call: { name: run.tool, parameters: {} },
						outputs: [{ text: outcome.resultText }],
						display: true,
						external: false,
					},
				});
				for (const update of outcome.extraUpdates ?? []) push(update);
			} catch (err) {
				logger.warn({ err: String(err), runId: run.runId }, "[sub-agent] resuming a run failed");
				push(
					toolError(
						run.toolUuid,
						`The helper failed: ${err instanceof Error ? err.message : String(err)}`
					)
				);
				push(cardUpdate(run, "failed"));
			} finally {
				stopRenewing();
				// A Stop that came meanwhile abandoned the row: only a running one is finished.
				await collections.subAgentRuns
					.updateOne(
						{ runId: run.runId, status: "running" },
						{ $set: { status: "done", updatedAt: new Date() } }
					)
					.catch(() => undefined);
			}
		})
	).then(() => undefined);

	let settled = false;
	void finished.finally(() => {
		settled = true;
		wake?.();
	});
	for (;;) {
		while (buffer.length > 0) yield buffer.shift() as MessageUpdate;
		if (settled) break;
		await new Promise<void>((resolve) => {
			wake = resolve;
			if (buffer.length > 0 || settled) resolve();
		});
		wake = undefined;
	}
	while (buffer.length > 0) yield buffer.shift() as MessageUpdate;
}

/**
 * Runs of the turn that cannot carry on (the turn's tools do not include them any more): closed,
 * with an error on the parent's call so the model is not left waiting for a result.
 */
export async function closeUnresumedSubAgents(
	conversationId: ObjectId,
	messageId: string,
	reason: string
): Promise<MessageUpdate[]> {
	const updates: MessageUpdate[] = [];
	for (const run of await claimAnswered(conversationId, messageId)) {
		await collections.subAgentRuns.updateOne(
			{ runId: run.runId, status: "running" },
			{ $set: { status: "abandoned", updatedAt: new Date() } }
		);
		updates.push(toolError(run.toolUuid, reason), cardUpdate(run, "failed"));
	}
	return updates;
}

/** The cards of helpers still at work or waiting in a turn the user stopped, saying so. */
export function stoppedCards(updates: readonly MessageUpdate[]): MessageSubAgentUpdate[] {
	return updates.flatMap((update) =>
		update.type === MessageUpdateType.SubAgent &&
		(update.status === "running" || update.status === "waiting")
			? [{ ...update, status: "stopped" as const }]
			: []
	);
}

/**
 * The user stopped the turn: runs still waiting or decided are abandoned, and their cards say
 * stopped. Returns the card updates per message, for the caller to store with the turn. With a
 * `generationId`, only what that run paused.
 */
export async function stopSubAgentRuns(
	conversationId: ObjectId,
	generationId?: string,
	messageId?: string
): Promise<Map<string, MessageUpdate[]>> {
	const stopped = new Map<string, MessageUpdate[]>();
	const rows = await collections.subAgentRuns
		.find({
			conversationId,
			...(generationId ? { generationId } : {}),
			...(messageId ? { messageId } : {}),
			status: { $in: ["waiting", "answered", "running"] },
		})
		.toArray();
	for (const run of rows) {
		const closed = await collections.subAgentRuns.updateOne(
			{ runId: run.runId, status: { $in: ["waiting", "answered", "running"] } },
			{ $set: { status: "abandoned", updatedAt: new Date() } }
		);
		if (closed.matchedCount === 0) continue;
		const list = stopped.get(run.messageId) ?? [];
		list.push(cardUpdate(run, "stopped"));
		stopped.set(run.messageId, list);
	}
	return stopped;
}
