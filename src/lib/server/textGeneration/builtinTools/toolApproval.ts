import { heldSignIn } from "#lib/server/code/stepUp.ts";
import { randomUUID } from "crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import type {
	ElicitationRequestPayload,
	QueuedApprovalCall,
	SubAgentAsk,
} from "#lib/types/McpElicitation.ts";
import type { ElicitationSink } from "#lib/server/mcp/elicitation.ts";
import { knownNotAPicture } from "#lib/server/webFetchCache.ts";
import { requestedAddress } from "#lib/utils/webAddress.ts";
import { WEB_FETCH_TOOL_NAME } from "./fetchUrlUtils";
import { getElicitationTimeoutMs } from "#lib/server/mcp/elicitationConfig.ts";
import { MessageElicitationUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";

/** Scopes offered by the tool-approval card (ADR 0075). */
export const TOOL_APPROVAL_SCOPE_FIELD = "scope";
export const TOOL_APPROVAL_ONCE = "once";
export const TOOL_APPROVAL_CONVERSATION = "conversation";

const turnLocks = new Map<string, Promise<unknown>>();

/** Runs `task` after every earlier task with the same key has finished. */
function withTurnLock<T>(key: string, task: () => Promise<T>): Promise<T> {
	const previous = turnLocks.get(key) ?? Promise.resolve();
	const run = previous.then(task, task);
	const tail = run.catch(() => undefined);
	turnLocks.set(key, tail);
	void tail.then(() => {
		if (turnLocks.get(key) === tail) turnLocks.delete(key);
	});
	return run;
}

/**
 * Parks a call gated by the global tool-approval policy
 * (`Settings.toolApprovalPolicy === "manual"`): `web_fetch` reading a page
 * neither the user nor `web_search` supplied, or any MCP tool. Reuses the
 * same durable-elicitation storage and UI as `ask_user_question` and MCP
 * elicitations; the resume path (`resumeElicitation.ts`) is what makes this
 * one different — it re-issues the call rather than just returning the
 * answer as text, and pops the next queued call once this one resolves.
 *
 * `expiresAt` is set (unlike the older per-tool prompts this replaces) so an
 * unanswered approval fails closed: the deny-timeout sweep
 * (`toolApprovalSweeper.ts`) denies it once the deadline passes, rather than
 * leaving the model's call parked forever.
 */
export async function openToolApprovalPrompt({
	sink,
	toolUuid,
	toolCallId,
	messageId,
	tool,
	args,
	mcp,
	queue,
	subAgent,
	codeRun,
	userId,
	sessionId,
	signal,
}: {
	sink: ElicitationSink;
	toolUuid: string;
	toolCallId: string;
	messageId: string;
	/** Grant key: server-qualified (`"server:tool"`) for MCP, else the builtin name (`"web_fetch"`). */
	tool: string;
	args: Record<string, unknown>;
	mcp?: { server: string; toolName: string };
	queue: QueuedApprovalCall[];
	/**
	 * The helper the call belongs to (ADR 0147). The card names it, and an answer is recorded on the
	 * paused run instead of running the call. Only one card of a turn shows at a time: a helper's ask
	 * made while another is open waits in that one's queue, and `queued` says so.
	 */
	subAgent?: SubAgentAsk;
	/** The code run that waits on this card (ADR 0141): the card names it, and nothing parks. */
	codeRun?: { executionId: string };
	userId?: ObjectId;
	sessionId?: string;
	/** The turn's own signal: a prompt recorded as the user stops the turn is withdrawn, never shown. */
	signal?: AbortSignal;
}): Promise<{ opened: boolean; queued?: boolean; elicitationId?: string; reason?: string }> {
	// Helpers of one turn run side by side in one process: which of them opens the card and which
	// queues behind it is decided one at a time, or both would find nothing open and show a card.
	if (!subAgent) {
		return openPrompt();
	}
	return withTurnLock(`${sink.conversationId}:${messageId}`, openPrompt);

	/** Only for the card's words: an address it cannot look up gets the usual ones. */
	async function wasNotAPicture(): Promise<boolean> {
		const url = requestedAddress(args.url);
		if (!url) return false;
		return knownNotAPicture(sink.conversationId, url).catch((err) => {
			logger.warn({ err: String(err) }, "web_fetch_not_a_picture_lookup_failed");
			return false;
		});
	}

	async function openPrompt(): Promise<{
		opened: boolean;
		queued?: boolean;
		elicitationId?: string;
		reason?: string;
	}> {
		if (subAgent) {
			const entry: QueuedApprovalCall = {
				toolUuid,
				toolCallId,
				tool,
				args,
				...(mcp ? { mcp } : {}),
				subAgent,
			};
			try {
				// Atomic: an ask answered a moment ago matches nothing, and this one opens its own card.
				const carrier = await collections.mcpElicitations.updateOne(
					{
						conversationId: sink.conversationId,
						status: "pending",
						"pending.kind": "tool-approval",
						"pending.messageId": messageId,
						expiresAt: { $gt: new Date() },
					},
					{ $push: { "pending.queue": { $each: [entry, ...queue] } } } as never
				);
				if (carrier.matchedCount > 0) return { opened: true, queued: true };
			} catch (err) {
				logger.error({ err, tool }, "[tool-approval] failed to queue behind an open prompt");
				return { opened: false, reason: "could not be recorded" };
			}
		}
		const elicitationId = randomUUID();
		const notAPicture = tool === WEB_FETCH_TOOL_NAME && (await wasNotAPicture());
		const expiresAt = new Date(Date.now() + getElicitationTimeoutMs());
		const request: ElicitationRequestPayload = {
			elicitationId,
			server: tool,
			mode: "form",
			message: subAgent
				? `A helper wants to call ${tool}.`
				: codeRun
					? `Code the assistant is running wants to call ${tool}.`
					: `The assistant wants to call ${tool}.`,
			fields: [
				{
					kind: "select",
					name: TOOL_APPROVAL_SCOPE_FIELD,
					title: "Allow this call?",
					required: true,
					multiple: false,
					options: [
						{ value: TOOL_APPROVAL_ONCE, label: "Allow this one call" },
						{
							value: TOOL_APPROVAL_CONVERSATION,
							label: "Allow this tool for the rest of the conversation",
						},
					],
				},
			],
			toolApproval: { tool, args, ...(notAPicture ? { notAPicture: true } : {}) },
			...(subAgent ? { helper: { kind: subAgent.kind, title: subAgent.title } } : {}),
		};
		const now = new Date();
		// A turn held to a sign-in asks as it, so that an ask nobody answers stays held to it.
		const held = heldSignIn();
		const askedIn = held ? held.sessionId : sessionId;

		try {
			await collections.mcpElicitations.insertOne({
				_id: new ObjectId(),
				elicitationId,
				conversationId: sink.conversationId,
				...(sink.generationId ? { generationId: sink.generationId } : {}),
				status: "pending",
				request,
				expiresAt,
				pending: {
					kind: "tool-approval",
					tool,
					args,
					messageId,
					toolCallId,
					toolUuid,
					queue,
					...(subAgent ? { subAgent } : {}),
					...(codeRun ? { codeRun } : {}),
					...(mcp ? { mcp } : {}),
					...(userId ? { userId } : {}),
					...(askedIn ? { sessionId: askedIn } : {}),
					...(held?.authTime ? { authTime: held.authTime } : {}),
				},
				createdAt: now,
				updatedAt: now,
			});
		} catch (err) {
			logger.error({ err, tool }, "[tool-approval] failed to record prompt");
			return { opened: false, reason: "could not be recorded" };
		}
		if (signal?.aborted) {
			await collections.mcpElicitations
				.deleteOne({ elicitationId, status: "pending" })
				.catch((err) => logger.error({ err, tool }, "[tool-approval] failed to withdraw prompt"));
			return { opened: false, reason: "the turn was stopped" };
		}

		sink.emit({
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Request,
			request,
			expiresAt: expiresAt.getTime(),
			toolUuid,
		});
		return { opened: true, elicitationId };
	}
}
