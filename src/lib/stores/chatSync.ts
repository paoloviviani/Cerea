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

function dropProjectRows(id: string): void {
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

/** A chat was deleted: it leaves both lists, and its project's count is read again. */
export function chatDeleted(convs: Conversations, id: string): void {
	convs?.remove(id);
	dropProjectRows(id);
	projectsChanged();
	chatsChanged();
}

/** A project was deleted: its chats went with it, or (kept) are in no project. */
export function projectDeleted(convs: Conversations, projectId: string, keepChats: boolean): void {
	convs?.dropProject(projectId, keepChats);
	delete projectsTreeCache.chats[projectId];
	projectsTreeCache.projects = projectsTreeCache.projects.filter((p) => p.id !== projectId);
	projectsChanged();
	chatsChanged();
}
