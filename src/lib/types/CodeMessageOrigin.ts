import type { ObjectId } from "mongodb";
import type { OwnerKey } from "./OwnerKey";

/**
 * Who wrote a prompt Cerea sent to a coding-agent session (ADR 0156), keyed by the `clientMessageId`
 * the machine echoes on the user message it creates. Never the text: only which kind of sender it
 * was, so the reviewer of that session can tell the user's own words from a model's.
 *
 * - `typed`: the user in the composer, or a fork or handoff prompt.
 * - `command`: a slash command the user ran. Only its `/name arguments` is theirs, and only when the
 *   machine marked the message as a command; the expanded template never is.
 * - `schedule`: a schedule's run, whose current prompt a person wrote.
 * - `schedule-model`: a schedule's run whose prompt the chat assistant or an agent wrote (`writer`).
 * - `chat`: the chat model, through `agent_start` or `agent_send` (`conversationId` when known).
 */
export type PromptOrigin =
	| "typed"
	| "command"
	| "schedule"
	| "schedule-model"
	| "chat"
	/** Not a prompt: Cerea created the session (the row's id is `CREATED_MARKER`). */
	| "created";

export interface CodeMessageOriginRow {
	_id: ObjectId;
	userId: OwnerKey;
	deviceId: string;
	sessionId: string;
	clientMessageId: string;
	origin: PromptOrigin;
	/** The app sign-in a `typed` or `command` prompt came through; absent for the web interface. */
	appSignInId?: string;
	/** Who wrote a `schedule-model` prompt. */
	writer?: "chat" | "agent";
	/** The chat behind a `chat` prompt. */
	conversationId?: ObjectId;
	/** The chat's own message (the turn that called `agent_start` or `agent_send`), when known. */
	chatMessageId?: string;
	/** Attached files that are not images, sent with the prompt; absent when none. */
	files?: number;
	/** Attached pictures; absent when none. */
	pictures?: number;
	/** Whether the composer saw pasted or quoted text; absent when nothing tracked it. */
	pasted?: boolean;
	/** The prompt never reached the agent (withdrawn from the queue, or refused). */
	withdrawn?: true;
	at: Date;
}
