/**
 * Keeps the lists of chats in step with what happens to them elsewhere: another window, another
 * device, a scheduled run. The event stream names each change (`conversation`), or says that it
 * may have missed some (`resync`); the lists on screen take out or read again what that touches.
 *
 * At most one round a second, none while the page is hidden (one when it is back) and none while a
 * row is being renamed, so that a burst costs one read and nothing moves under the user.
 */
import { subscribeFeed, type FeedEvent } from "#lib/stores/eventFeed.svelte.ts";
import { dropProjectRows } from "#lib/stores/chatSync.ts";
import { projectsChanged } from "#lib/stores/projectsRevision.ts";
import { projectsTreeCache } from "#lib/stores/projectsTreeCache.svelte.ts";
import { chatsChanged } from "#lib/stores/codeSessionChats.svelte.ts";
import type { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
import { listChats } from "#lib/utils/chatApi.ts";
import { headLimit } from "#lib/utils/mergeHead.ts";

const GAP_MS = 1000;

export interface ChatChanges {
	/** Something may have been missed. */
	reset: boolean;
	/** Conversation id → the kinds of change the stream named. */
	changes: Map<string, Set<string>>;
}

/** False: it could not apply the changes now, and wants them again. */
type Reader = (changes: ChatChanges) => Promise<boolean>;

const readers = new Set<Reader>();
let waiting: ChatChanges | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let reading = false;
let readAt = 0;
let holds = 0;

function add(more: ChatChanges) {
	waiting ??= { reset: false, changes: new Map() };
	waiting.reset ||= more.reset;
	for (const [id, kinds] of more.changes) {
		waiting.changes.set(id, new Set([...(waiting.changes.get(id) ?? []), ...kinds]));
	}
}

function schedule(delay = Math.max(0, readAt + GAP_MS - Date.now())) {
	if (timer || reading || !waiting || holds > 0 || document.hidden) return;
	timer = setTimeout(() => void flush(), delay);
}

async function flush() {
	timer = undefined;
	const batch = waiting;
	if (!batch || holds > 0 || document.hidden) return;
	waiting = null;
	reading = true;
	readAt = Date.now();
	let again = false;
	for (const reader of [...readers]) {
		try {
			if (!(await reader(batch))) again = true;
		} catch (err) {
			// One list's failure must not keep the others from following.
			console.error("[chatFollow]", err);
		}
	}
	reading = false;
	if (again) add(batch);
	schedule();
}

function onFeed(event: FeedEvent) {
	if (event.kind === "resync") add({ reset: true, changes: new Map() });
	else if (event.kind === "conversation") {
		add({ reset: false, changes: new Map([[event.conversationId, new Set([event.change])]]) });
	} else return;
	schedule();
}

/** Hold the lists still, as while a row is being renamed; call the result to let go. */
export function holdChats(): () => void {
	holds += 1;
	return () => {
		holds -= 1;
		schedule();
	};
}

export const chatsHeld = () => holds > 0;

/** For a list of its own (the All chats page), while it is on screen. */
export function onChatChanges(reader: Reader): () => void {
	readers.add(reader);
	return () => void readers.delete(reader);
}

type Conversations = ReturnType<typeof useConversationsStore>;

/** The sidebar's lists: the date list and the Projects tree. */
async function followSidebar(convs: Conversations, { reset, changes }: ChatChanges) {
	let read = reset;
	let projects = reset;
	let sessions = false;
	const renamed: string[] = [];
	for (const [id, kinds] of changes) {
		const listed = convs.list.find((chat) => String(chat.id) === id);
		const filed = Object.values(projectsTreeCache.chats).some((rows) =>
			rows.some((row) => row.id === id)
		);
		if (kinds.has("deleted") || kinds.has("archived")) {
			convs.remove(id);
			dropProjectRows(id);
			sessions = true;
			// Not in the date list: it may be in a folder that was never opened, and counted there.
			projects ||= filed || !listed || !!listed.projectId;
		}
		if (kinds.has("deleted")) continue;
		if (kinds.has("created") || kinds.has("moved") || kinds.has("unarchived")) {
			read = projects = true;
			sessions ||= kinds.has("unarchived");
		}
		if (kinds.has("renamed")) {
			read = true;
			renamed.push(id);
			projects ||= filed || !listed || !!listed.projectId;
		}
	}
	if (read) {
		const revision = convs.revision;
		let head: Awaited<ReturnType<typeof listChats>> | undefined;
		try {
			head = await listChats({ limit: headLimit(convs.list.length) });
		} catch {
			// The list stays; the next change or reconnection reads it.
		}
		// Changed here while the read was out, or a rename began: its answer may be behind.
		if (convs.revision !== revision || chatsHeld()) return false;
		for (const id of renamed) convs.forgetTitle(id);
		if (head) convs.follow(head);
	}
	if (projects) projectsChanged();
	if (sessions) chatsChanged();
	return true;
}

/** Follows the stream for the sidebar; call the result to stop. */
export function followChats(convs: Conversations): () => void {
	const sidebar = onChatChanges((changes) => followSidebar(convs, changes));
	const offFeed = subscribeFeed(onFeed);
	const onVisibility = () => {
		// The reconnection's `resync` joins what was waiting.
		if (document.hidden) {
			clearTimeout(timer);
			timer = undefined;
		} else schedule(GAP_MS);
	};
	document.addEventListener("visibilitychange", onVisibility);
	return () => {
		sidebar();
		offFeed();
		document.removeEventListener("visibilitychange", onVisibility);
		clearTimeout(timer);
		timer = undefined;
		waiting = null;
		readAt = 0;
	};
}
