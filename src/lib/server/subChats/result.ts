/** What a sub-chat's work for one row came to, read from the sub-chat itself. */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { latestTurnGeneration } from "#lib/server/generation/turnLog.ts";
import { TURN_STOPPED_ERROR } from "#lib/server/generation/turnState.ts";
import { MessageUpdateType, MessageCodeExecutionUpdateType } from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";
import type { SubChatRun, SubChatRunOutcome } from "#lib/types/SubChatRun.ts";
import { safeSlice } from "#lib/utils/cutText.ts";
import { streamErrorOf, turnStateOf } from "#lib/utils/generationState.ts";
import { stripThink } from "#lib/utils/stripThink.ts";

/** What `task_read` gives of a background sub-agent's result. */
export const SUB_CHAT_RESULT_CHARS = 14_000;

/**
 * The row's message and what followed it on the newest branch, up to the next hand-off: what the
 * user adds extends the work, a follow-up is its own row's. Empty when the message is not there.
 */
export function branchOf(messages: Message[], messageId: string): Message[] {
	const byId = new Map(messages.map((message) => [message.id, message]));
	const branch: Message[] = [];
	let node = byId.get(messageId);
	while (node && branch.length < messages.length) {
		branch.push(node);
		node = (node.children ?? [])
			.map((id) => byId.get(id))
			.findLast((child) => child && !(child.from === "user" && child.origin === "chat"));
	}
	return branch;
}

export async function replyOf(
	conversationId: ObjectId,
	messageId: string
): Promise<Message | undefined> {
	const conv = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { messages: { $elemMatch: { id: messageId } } } }
	);
	return conv?.messages?.[0];
}

/** From the row's message to the reply it was judged by, whatever the chat has grown since. */
function judgedPath(messages: Message[], messageId: string, replyId?: string): Message[] {
	const byId = new Map(messages.map((message) => [message.id, message]));
	const reply = replyId ? byId.get(replyId) : undefined;
	const ids = reply ? [...(reply.ancestors ?? []), reply.id] : [];
	const from = ids.indexOf(messageId);
	return from < 0 ? [] : ids.slice(from).flatMap((id) => byId.get(id) ?? []);
}

/** How a reply that nothing is writing any more ended. */
export async function outcomeOf(
	conversationId: ObjectId,
	reply: Message | undefined
): Promise<{ outcome: SubChatRunOutcome; error?: string }> {
	if (reply?.from !== "assistant") return { outcome: "interrupted" };
	const [state, generation] = await Promise.all([
		collections.turnStates.findOne(
			{ conversationId, messageId: reply.id },
			{ projection: { status: 1, error: 1 } }
		),
		latestTurnGeneration(conversationId, reply.id),
	]);
	// Both records expire; the message keeps the turn's own last word.
	const own = state || generation ? undefined : turnStateOf(reply);
	const turn = state ?? (own && { status: own.state, error: own.error });
	if (turn?.error === TURN_STOPPED_ERROR || generation?.stop) return { outcome: "stopped" };
	// A run that honoured a Stop ended its turn; one that died with its process did not.
	if (reply.interrupted) return { outcome: turn?.status === "done" ? "stopped" : "interrupted" };
	const streamError = streamErrorOf(reply);
	if (generation?.status === "error" || turn?.status === "failed" || streamError) {
		return { outcome: "failed", error: streamError ?? turn?.error ?? "The reply failed." };
	}
	// Never ran, or died before it could say how it ended.
	if ((!generation && !turn) || (turn && turn.status !== "done")) {
		return { outcome: "interrupted" };
	}
	return { outcome: "finished" };
}

export interface SubChatResult {
	/** The row's outcome, or where it stands while it has none. */
	state: SubChatRunOutcome | "queued" | "running";
	error?: string;
	text: string;
	/** The files the sub-chat made. An id is the file's hash in that chat. */
	files: { name: string; id: string }[];
}

function filesOf(replies: Message[]): SubChatResult["files"] {
	const files = new Map<string, string>();
	for (const reply of replies) {
		for (const file of reply.files ?? []) {
			if (file.type === "hash") files.set(file.name, file.value);
		}
		for (const update of reply.updates ?? []) {
			if (
				update.type === MessageUpdateType.CodeExecution &&
				update.subtype === MessageCodeExecutionUpdateType.Resolved
			) {
				for (const file of update.files ?? []) files.set(file.name, file.sha256);
			}
		}
	}
	return [...files].map(([name, id]) => ({ name, id }));
}

export async function runResult(row: SubChatRun): Promise<SubChatResult> {
	const conv = await collections.conversations.findOne(
		{ _id: row.subChatId },
		{ projection: { messages: 1 } }
	);
	const messages = conv?.messages ?? [];
	const path =
		row.state === "ended"
			? judgedPath(messages, row.messageId, row.resultMessageId)
			: branchOf(messages, row.messageId);
	const replies = path.filter((message) => message.from === "assistant");
	const full = stripThink(replies.at(-1)?.content ?? "");
	const cut =
		full.length > SUB_CHAT_RESULT_CHARS ? `${safeSlice(full, 0, SUB_CHAT_RESULT_CHARS)}…` : full;
	const unread = row.sessionsUnread
		? "[The outcome of an agent session was not read: its computer could not be reached.]"
		: "";
	return {
		state: row.outcome ?? (row.state === "queued" ? "queued" : "running"),
		...(row.error ? { error: row.error } : {}),
		text: [cut, unread].filter(Boolean).join("\n\n"),
		files: filesOf(replies),
	};
}
