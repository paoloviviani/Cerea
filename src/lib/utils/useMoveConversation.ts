/**
 * Moving a conversation into, between and out of projects, from any surface.
 *
 * One function for the menu, the picker and the drag, so each of them updates
 * the same things afterwards: the sidebar's flat list (a project chat is left
 * out of it), the Projects tree (`projectsChanged`) and a toast. The rules
 * themselves are the server's (`PATCH /api/v3/conversations/{id}`).
 *
 * Call it during component initialisation: it reads two stores from context.
 */

import { changeChat, refusalMessage } from "#lib/utils/chatApi.ts";
import { m } from "#lib/paraglide/messages.js";
import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
import { useNotificationsStore } from "#lib/stores/notifications.svelte.ts";
import { projectsChanged } from "#lib/stores/projectsRevision.ts";

export interface MovableChat {
	id: string;
	title: string;
	model?: string;
	updatedAt?: Date | string;
	lastActivityAt?: Date | string;
}

export interface MoveTarget {
	id: string;
	name: string;
}

export function useMoveConversation() {
	const convs = useConversationsStore();
	const toasts = useNotificationsStore();

	/**
	 * @param to the project to move into, or null to take the chat out
	 * @param fromName the project it leaves, for the "Removed from" toast
	 * @returns whether the move happened
	 */
	return async function move(
		chat: MovableChat,
		to: MoveTarget | null,
		fromName?: string
	): Promise<boolean> {
		try {
			await changeChat(chat.id, { projectId: to ? to.id : null });
		} catch (err) {
			toasts?.pushMessage(refusalMessage(err, m["projects.move.failed"]()), "error");
			return false;
		}

		if (convs) {
			const listed = convs.list.some((entry) => String(entry.id) === chat.id);
			if (listed) {
				convs.setProject(chat.id, to?.id);
			} else if (!to) {
				convs.prepend({
					id: chat.id,
					title: chat.title,
					model: chat.model,
					updatedAt: chat.updatedAt ? new Date(chat.updatedAt) : new Date(),
					...(chat.lastActivityAt || chat.updatedAt
						? { lastActivityAt: new Date((chat.lastActivityAt ?? chat.updatedAt) as Date | string) }
						: {}),
				});
			}
		}
		projectsChanged();
		toasts?.pushMessage(
			to
				? m["projects.move.moved_to"]({ name: to.name })
				: m["projects.move.removed_from"]({ name: fromName ?? m["projects.move.the_project"]() })
		);
		return true;
	};
}
