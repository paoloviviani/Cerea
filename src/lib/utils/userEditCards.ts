import type { ArtifactEdit, Message } from "#lib/types/Message.ts";

/** A hand edit that is shown as a card on the user's side of the chat. */
export interface UserEditCard {
	/** The answer the edited version belongs to (where the edit is stored). */
	messageId: Message["id"];
	edit: ArtifactEdit;
}

type Placed = Pick<Message, "id" | "from"> & Partial<Pick<Message, "createdAt" | "artifactEdits">>;

function timeOf(value: Date | string | number | undefined): number | undefined {
	if (value === undefined) return undefined;
	const ms = new Date(value).getTime();
	return Number.isNaN(ms) ? undefined : ms;
}

/**
 * Where each hand edit of an artifact shows in the chat: the id of the message it follows.
 *
 * An edit is stored on the answer its version belongs to, but it was made later, so its card sits
 * where it happened. A normal edit follows everything that existed when it was saved: the
 * answer's turn and then, if the user had already written again, those messages up to the first
 * one written after it. An edit saved because the assistant was about to touch the document (the
 * user's last words before the turn, `beforeAssistant`) follows the user message that started
 * that turn, before the assistant's answer. A message without a time is taken to be newer than the
 * edit. Pure; the same input always gives the same places.
 */
export function userEditPlacements(messages: Placed[]): Map<string, UserEditCard[]> {
	const placed = new Map<string, UserEditCard[]>();
	const ids = new Set(messages.map((message) => message.id));
	messages.forEach((host, hostIndex) => {
		if (host.from !== "assistant") return;
		for (const edit of host.artifactEdits ?? []) {
			if (edit.branchId && !ids.has(edit.branchId)) continue;
			const at = timeOf(edit.at);
			let anchor = host.id;
			let following = hostIndex + 1;
			if (at === undefined) {
				// No time to place it by: it stays right after its answer.
			} else if (edit.beforeAssistant) {
				for (; following < messages.length; following++) {
					const next = messages[following];
					const sent = timeOf(next.createdAt);
					if (next.from !== "user") continue;
					if (sent === undefined || sent > at) break;
					anchor = next.id;
				}
			} else {
				for (; following < messages.length; following++) {
					const sent = timeOf(messages[following].createdAt);
					if (sent === undefined || sent > at) break;
					anchor = messages[following].id;
				}
			}
			const list = placed.get(anchor) ?? [];
			list.push({ messageId: host.id, edit });
			placed.set(anchor, list);
		}
	});
	return placed;
}
