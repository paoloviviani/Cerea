/**
 * A replay of an agent transcript brings only its newest page. Where that page joins what is on
 * screen, the older messages already loaded stay, so a reader among them keeps their place.
 */

import {
	MessageElicitationUpdateType,
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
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

/** An update as the same whenever it was sent. */
const written = (update: MessageUpdate) =>
	JSON.stringify(update, (key, value) => (key === "serverNow" ? undefined : value));

/**
 * Whether `shown` has all that `part`, a page's share of the same turn, holds. A person can steer a
 * running turn, so a screen left before the answer does not have the turn whole.
 */
function holds(shown: Message, part: Message): boolean {
	const updates = (part.updates ?? []).filter((u) => u.type !== MessageUpdateType.Stream);
	const have = new Set((shown.updates ?? []).map(written));
	return (
		(part.content !== "" || updates.length > 0) &&
		shown.content.endsWith(part.content) &&
		updates.every((u) => have.has(written(u)))
	);
}

/** Cut off: a tool call with no outcome, or a turn seen running and never seen ending. */
function unfinished(message: Message): boolean {
	const open = new Set<string>();
	let started = false;
	let ended = false;
	for (const update of message.updates ?? []) {
		if (update.type === MessageUpdateType.TurnState) {
			started = true;
			ended ||= update.state === "done" || update.state === "failed";
		} else if (update.type === MessageUpdateType.Tool) {
			if (update.subtype === MessageToolUpdateType.Call) open.add(update.uuid);
			else if (
				update.subtype === MessageToolUpdateType.Result ||
				update.subtype === MessageToolUpdateType.Error
			)
				open.delete(update.uuid);
		}
	}
	return open.size > 0 || (started && !ended);
}

/**
 * `fresh` (the newest page) with the older messages of `shown` in front of it, or null when the two
 * do not surely join, and the older pages load again on scroll. Every message of `shown` from the
 * join on must be in `fresh`, in the same order. The join is at the page's first message, or, when
 * the page starts in the middle of a turn, at its first prompt (ids can be reused, so no later one).
 */
export function keepOlderMessages(shown: Message[], fresh: Message[]): Message[] | null {
	const find = (message: Message | undefined) =>
		message?.machineMessageId ? shown.findIndex((other) => sameMessage(other, message)) : -1;
	let start = 0;
	let at = find(fresh[0]);
	if (at < 0 && fresh[0]?.from === "assistant") {
		start = fresh.findIndex((message) => message.from === "user");
		at = find(fresh[start]);
	}
	if (at <= 0) return null;
	const tail = shown.slice(at).filter((other) => other.machineMessageId);
	const again = fresh.slice(start).filter((other) => other.machineMessageId);
	if (!tail.every((other, i) => again[i] && sameMessage(other, again[i]))) return null;
	const older = shown.slice(0, at).map(settled);
	if (start > 0) {
		// The page's own share of the turn above the prompt is dropped for what is on screen.
		const above = older[at - 1];
		if (start > 1 || above.from !== "assistant" || !holds(above, fresh[0])) return null;
	} else {
		const before = older.findLast((message) => message.from === "assistant");
		// With no answer under the prompt, it may be a steer, and the turn above still going.
		const answered = shown.slice(at).some((message) => message.from === "assistant");
		if (!answered || (before && unfinished(before))) return null;
	}
	return [...older, ...fresh.slice(start)];
}
