/**
 * The open files of the /code Files pane, per workspace, for the life of the
 * page (ADR 0135 part 4). The pane unmounts when the person switches to the
 * chat and back; their tabs, and the unsaved text in them, are still there
 * when it returns. Memory only, never storage: unsaved text is not written
 * anywhere a reload or another user of the browser could find it. Emptied
 * with the rest of the code panel's cache at sign-out.
 */
import { browser } from "$app/environment";
import type { FileEntry, FilesReadResult } from "$lib/types/machineProtocol";

export interface FileTab {
	path: string;
	entry: FileEntry;
	/** What was read, with its revision: a save carries it, the live refresh compares it. */
	file: FilesReadResult | null;
	/** The file's text as read (all of it when `file.eof`). */
	text: string;
	/** Unsaved edits, or null. */
	draft: string | null;
	/** What is on disk now when it changed under unsaved edits. */
	externalRevision: string | null;
}

export interface WorkspaceTabs {
	tabs: FileTab[];
	/** The tab shown, or null when the tree is. */
	active: string | null;
}

const tabsByWorkspace = new Map<string, WorkspaceTabs>();

export const tabsKey = (deviceId: string, workspaceId: string) => `${deviceId}:${workspaceId}`;

export function recallTabs(key: string): WorkspaceTabs {
	const kept = browser ? tabsByWorkspace.get(key) : undefined;
	return kept ? { tabs: [...kept.tabs], active: kept.active } : { tabs: [], active: null };
}

export function rememberTabs(key: string, value: WorkspaceTabs): void {
	if (!browser) return;
	if (value.tabs.length === 0) tabsByWorkspace.delete(key);
	else tabsByWorkspace.set(key, { tabs: [...value.tabs], active: value.active });
}

export function clearFileTabs(): void {
	tabsByWorkspace.clear();
}
