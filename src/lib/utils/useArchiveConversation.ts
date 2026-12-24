/**
 * Archiving and unarchiving a conversation, from any surface.
 *
 * One function pair for the sidebar's `⋯`, the /chats rows and the Archived
 * tab, so each updates the same things afterwards: the sidebar's flat list, the
 * Projects tree (an archived project chat leaves its project) and a toast. The
 * rules are the server's (`PATCH /api/v3/conversations/{id}`, `{ archived }`).
 * There is no undo toast: the Archived tab is the way back.
 *
 * Call it during component initialisation: it reads two stores from context.
 */

import { changeChat } from "#lib/utils/chatApi.ts";
import { m } from "#lib/paraglide/messages.js";
import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
import { useNotificationsStore } from "#lib/stores/notifications.svelte.ts";
import { projectsChanged } from "#lib/stores/projectsRevision.ts";
import { chatsChanged } from "#lib/stores/codeSessionChats.svelte.ts";
import { archivedHere } from "#lib/stores/chatFollow.ts";

export function useArchiveConversation() {
	const convs = useConversationsStore();
	const toasts = useNotificationsStore();

	/** The request alone, no toast: `null` when it failed. */
	async function patch(id: string, archived: boolean): Promise<{ leftProject: boolean } | null> {
		try {
			archivedHere(id, archived);
			const chat = await changeChat(id, { archived });
			// An archived chat's sessions stand on their own; unarchived, they are its again.
			chatsChanged();
			return { leftProject: chat.leftProject === true };
		} catch {
			return null;
		}
	}

	async function send(
		id: string,
		archived: boolean,
		failed: string
	): Promise<{ leftProject: boolean } | null> {
		const result = await patch(id, archived);
		if (!result) toasts?.pushMessage(failed, "error");
		return result;
	}

	/** Several chats, a few at a time; one summary toast is the caller's. */
	async function patchMany(ids: string[], archived: boolean) {
		const done: string[] = [];
		const failed: string[] = [];
		let leftProject = false;
		for (let at = 0; at < ids.length; at += 4) {
			await Promise.all(
				ids.slice(at, at + 4).map(async (id) => {
					const result = await patch(id, archived);
					if (result) {
						done.push(id);
						leftProject ||= result.leftProject;
					} else failed.push(id);
				})
			);
		}
		return { done, failed, leftProject };
	}

	return {
		/** @returns whether the chat was archived */
		async archive(id: string): Promise<boolean> {
			const result = await send(id, true, m["chat.archive.failed"]());
			if (!result) return false;
			convs?.remove(id);
			if (result.leftProject) projectsChanged();
			toasts?.pushMessage(
				result.leftProject
					? m["chat.archive.archived_left_project"]()
					: m["chat.archive.archived"]()
			);
			return true;
		},
		/**
		 * Archive many chats at once (the chats list's selection). Takes the
		 * archived ones out of the sidebar and tells the Projects tree; the
		 * caller shows the one summary toast from the result.
		 */
		async archiveMany(ids: string[]) {
			const result = await patchMany(ids, true);
			for (const id of result.done) convs?.remove(id);
			if (result.leftProject) projectsChanged();
			return result;
		},
		/** Unarchive many chats at once: they rejoin the sidebar's list. */
		async unarchiveMany(ids: string[]) {
			const result = await patchMany(ids, false);
			if (result.done.length > 0) await convs?.refresh();
			return result;
		},
		/** @returns whether the chat was unarchived */
		async unarchive(id: string): Promise<boolean> {
			const result = await send(id, false, m["chat.archive.unarchive_failed"]());
			if (!result) return false;
			// It rejoins the sidebar's list at its place by recent activity.
			await convs?.refresh();
			toasts?.pushMessage(m["chat.archive.unarchived"]());
			return true;
		},
	};
}
