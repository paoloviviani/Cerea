import { logger } from "$lib/server/logger";
import {
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageToolErrorUpdate,
	type MessageUpdate,
} from "$lib/types/MessageUpdate";

/**
 * Tool calls a turn made that never got an outcome. A call parked on the user's answer is not one
 * of them: the caller only asks after the turn was cut (stopped, capped, failed or reaped).
 */
export function danglingToolCalls(
	updates: readonly MessageUpdate[]
): Array<{ uuid: string; name: string }> {
	const answered = new Set<string>();
	for (const u of updates) {
		if (
			u.type === MessageUpdateType.Tool &&
			(u.subtype === MessageToolUpdateType.Result || u.subtype === MessageToolUpdateType.Error)
		)
			answered.add(u.uuid);
	}
	const out: Array<{ uuid: string; name: string }> = [];
	for (const u of updates) {
		if (
			u.type === MessageUpdateType.Tool &&
			u.subtype === MessageToolUpdateType.Call &&
			!answered.has(u.uuid)
		)
			out.push({ uuid: u.uuid, name: u.call.name });
	}
	return out;
}

/**
 * The words recorded as the call's result when the turn was cut before the call returned. It says
 * why (when known) and that the call may have partly run, so the model checks the state of the
 * world instead of repeating the call or assuming nothing happened.
 */
export function interruptedMessage(reason: string): string {
	return `Interrupted: ${reason}. The call may have run in part: check the current state before repeating it.`;
}

/** One specific Tool Error update per call that has no outcome, and a warning in the log. */
export function recordInterruptedCalls(
	updates: readonly MessageUpdate[],
	reason: string,
	context: { conversationId?: string; where: string }
): MessageToolErrorUpdate[] {
	const calls = danglingToolCalls(updates);
	if (calls.length === 0) return [];
	logger.warn(
		{
			conversationId: context.conversationId,
			reason,
			where: context.where,
			calls: calls.map((c) => c.name),
		},
		"[turn] tool calls cut off before their result was recorded"
	);
	return calls.map((c) => ({
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Error,
		uuid: c.uuid,
		message: interruptedMessage(reason),
	}));
}

/**
 * The placeholder a replay uses for a call with no recorded outcome (a turn cut where nothing
 * could be written: the process died, the database was out of reach). It carries what is known:
 * the message was marked interrupted, or it was not and the reason is lost. The wording keeps the
 * stable prefix older readers match.
 */
export function placeholderResult(messageInterrupted: boolean | undefined): string {
	const known = messageInterrupted
		? "the turn was stopped, or the server running it went away, while the call ran"
		: "the turn ended while the call ran, and the reason was not saved";
	return `Error: interrupted before a result was recorded (${known}; the call may have run in part: check the current state before repeating it)`;
}
