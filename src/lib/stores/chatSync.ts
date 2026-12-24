/**
 * A chat is listed twice: in the sidebar's date list (the conversations store) and, when it is in
 * a project, under Projects (`projectsTreeCache`). Every surface that renames or deletes one says
 * so here, so both follow, and so does the sidebar's filing of agent sessions under chats.
 */
import { projectsTreeCache } from "#lib/stores/projectsTreeCache.svelte.ts";
import { projectsChanged } from "#lib/stores/projectsRevision.ts";
import { chatsChanged } from "#lib/stores/codeSessionChats.svelte.ts";
import type { useConversationsStore } from "#lib/stores/conversations.svelte.ts";

type Conversations = ReturnType<typeof useConversationsStore> | undefined;

export function dropProjectRows(id: string): void {
	for (const [projectId, rows] of Object.entries(projectsTreeCache.chats)) {
		if (rows.some((row) => row.id === id)) {
			projectsTreeCache.chats[projectId] = rows.filter((row) => row.id !== id);
		}
	}
}

/** The user gave a chat a title (the server has accepted it). */
export function chatRenamed(convs: Conversations, id: string, title: string): void {
	convs?.update(id, { title, titleByUser: true });
	for (const rows of Object.values(projectsTreeCache.chats)) {
		const row = rows.find((entry) => entry.id === id);
		if (row) Object.assign(row, { title, titleByUser: true });
	}
}

/** Projects and session links are read again: once, however many were deleted. */
function reread(): void {
	projectsChanged();
	chatsChanged();
}

/** Chats were deleted: they leave both lists, and their projects' counts are read again. */
export function chatsDeleted(convs: Conversations, ids: string[]): void {
	if (ids.length === 0) return;
	for (const id of ids) {
		convs?.remove(id);
		dropProjectRows(id);
	}
	reread();
}

export function chatDeleted(convs: Conversations, id: string): void {
	chatsDeleted(convs, [id]);
}

/** Projects were deleted: their chats went with them, or (kept) are in no project. */
export function projectsDeleted(
	convs: Conversations,
	projectIds: string[],
	keepChats: boolean
): void {
	if (projectIds.length === 0) return;
	for (const id of projectIds) {
		convs?.dropProject(id, keepChats);
		delete projectsTreeCache.chats[id];
	}
	projectsTreeCache.projects = projectsTreeCache.projects.filter((p) => !projectIds.includes(p.id));
	reread();
}

export function projectDeleted(convs: Conversations, projectId: string, keepChats: boolean): void {
	projectsDeleted(convs, [projectId], keepChats);
}
