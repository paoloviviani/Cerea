/**
 * A replay of an agent transcript brings only its newest page. Where that page joins what is on
 * screen, the older messages already loaded stay, so a reader among them keeps their place.
 */

import { MessageElicitationUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";

const sameMessage = (a: Message, b: Message) =>
	a.machineMessageId === b.machineMessageId &&
	a.from === b.from &&
	// Some backends number messages per process: a prompt must also say the same.
	(a.from !== "user" || a.content === b.content);

/** An ask the older copy shows as unanswered: the replay brings back the ones still waiting. */
function settled(message: Message): Message {
	const answered = new Set(
		(message.updates ?? []).flatMap((u) =>
			u.type === MessageUpdateType.Elicitation &&
			u.subtype === MessageElicitationUpdateType.Resolved
				? [u.elicitationId]
				: []
		)
	);
	const updates = message.updates?.filter(
		(u) =>
			u.type !== MessageUpdateType.Elicitation ||
			u.subtype !== MessageElicitationUpdateType.Request ||
			answered.has(u.request.elicitationId)
	);
	return updates?.length === message.updates?.length ? message : { ...message, updates };
}

/**
 * `fresh` (the newest page) with the older messages of `shown` in front of it, or null when the two
 * do not join: every message of `shown` from the join on must be in `fresh`, in the same order. A
 * page may start in the middle of a turn, which `shown` holds whole, so the join may also be at a
 * later prompt.
 */
export function keepOlderMessages(shown: Message[], fresh: Message[]): Message[] | null {
	for (const [start, message] of fresh.entries()) {
		if (!message.machineMessageId || (start > 0 && message.from !== "user")) continue;
		const at = shown.findIndex((other) => sameMessage(other, message));
		if (at < 0) continue;
		if (at === 0) return null;
		const tail = shown.slice(at).filter((other) => other.machineMessageId);
		const again = fresh.slice(start).filter((other) => other.machineMessageId);
		if (!tail.every((other, i) => again[i] && sameMessage(other, again[i]))) return null;
		return [...shown.slice(0, at).map(settled), ...fresh.slice(start)];
	}
	return null;
}
