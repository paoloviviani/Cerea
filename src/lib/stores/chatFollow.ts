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
/** A read that failed is tried again this often, waiting longer each time. */
const RETRIES = 3;
const RETRY_MS = 2000;
/** A timer may fire this much before the time it was set for. */
const EARLY_MS = 100;
/** How long a read of everything, started elsewhere, stands in for one here. */
const COVERS_MS = 10_000;
/** How long after an unarchive here an `archived` event may be an earlier one arriving late. */
const LATE_MS = 30_000;

export interface ChatChanges {
	/** Something may have been missed. */
	reset: boolean;
	/** Conversation id → the kinds of change the stream named. */
	changes: Map<string, Set<string>>;
	/** When the last of them was heard. */
	changedAt?: number;
}

/** False: it could not apply the changes now, and wants them again. "failed": its read did. */
type Reader = (changes: ChatChanges) => Promise<boolean | "failed">;

const readers = new Set<Reader>();
let waiting: ChatChanges | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
/** The pending round is a retry's longer wait. */
let backingOff = false;
let reading = false;
let readAt = 0;
let holds = 0;
let failures = 0;
/** When the next retry is due: a round before then is an extra try, and is not counted. */
let retryAt = 0;
let readingAll: { at: number; ok: Promise<boolean> } | undefined;
const unarchived = new Map<string, number>();

/** The app is reading all it shows again (the sidebar's list included), so one read does. */
export function readingEverything(read: Promise<unknown>): void {
	readingAll = {
		at: Date.now(),
		ok: read.then(
			() => true,
			() => false
		),
	};
}

/** This window archives or unarchives a chat. */
export function archivedHere(id: string, archived: boolean): void {
	if (archived) unarchived.delete(id);
	else unarchived.set(id, Date.now());
}

/** Whether `archived` may be older than what was done here: then only a read says. */
export const mayBeLate = (id: string) => Date.now() - (unarchived.get(id) ?? -LATE_MS) < LATE_MS;

function add(more: ChatChanges) {
	waiting ??= { reset: false, changes: new Map() };
	waiting.reset ||= more.reset;
	waiting.changedAt = Math.max(waiting.changedAt ?? 0, more.changedAt ?? 0);
	for (const [id, kinds] of more.changes) {
		const all = new Set([...(waiting.changes.get(id) ?? []), ...kinds]);
		// The later of the two is how it is now.
		if (kinds.has("unarchived")) all.delete("archived");
		else if (kinds.has("archived")) all.delete("unarchived");
		waiting.changes.set(id, all);
	}
}

function schedule(delay = Math.max(0, readAt + GAP_MS - Date.now())) {
	if (timer || reading || !waiting || holds > 0 || document.hidden) return;
	timer = setTimeout(() => void flush(), delay);
}

async function flush() {
	timer = undefined;
	backingOff = false;
	const batch = waiting;
	if (!batch || holds > 0 || document.hidden) return;
	waiting = null;
	reading = true;
	readAt = Date.now();
	const early = failures > 0 && readAt < retryAt - EARLY_MS;
	let again = false;
	let failed = false;
	for (const reader of [...readers]) {
		try {
			const done = await reader(batch);
			if (done === "failed") failed = true;
			else if (!done) again = true;
		} catch (err) {
			// One list's failure must not keep the others from following.
			console.error("[chatFollow]", err);
		}
	}
	reading = false;
	let gaveUp = false;
	if (!failed) failures = 0;
	else if (!early) {
		failures += 1;
		gaveUp = failures > RETRIES;
		if (gaveUp) failures = 0;
		else retryAt = Date.now() + RETRY_MS * 2 ** (failures - 1);
	}
	// Events heard meanwhile are newer than the batch put back.
	const newer = waiting as ChatChanges | null;
	if (again || failed) {
		waiting = null;
		add(batch);
		if (newer) add(newer);
	}
	if (failed && !newer) {
		// Given up: it waits, with no timer, for the next change or reconnection to carry it.
		if (gaveUp) return;
		schedule(Math.max(0, retryAt - Date.now()));
		backingOff = timer !== undefined;
	} else schedule();
}

function onFeed(event: FeedEvent) {
	if (event.kind === "resync") add({ reset: true, changes: new Map() });
	else if (event.kind === "conversation") {
		add({
			reset: false,
			changes: new Map([[event.conversationId, new Set([event.change])]]),
			changedAt: Date.now(),
		});
	} else return;
	// Something new does not wait out a retry's back-off.
	if (backingOff) {
		clearTimeout(timer);
		timer = undefined;
		backingOff = false;
	}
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
async function followSidebar(
	convs: Conversations,
	{ reset, changes, changedAt = 0 }: ChatChanges
): Promise<boolean | "failed"> {
	let read = reset;
	let projects = reset;
	let sessions = false;
	const renamed: string[] = [];
	for (const [id, kinds] of changes) {
		const listed = convs.list.find((chat) => String(chat.id) === id);
		const filed = Object.values(projectsTreeCache.chats).some((rows) =>
			rows.some((row) => row.id === id)
		);
		const late = kinds.has("archived") && mayBeLate(id);
		if (late) read = true;
		if (kinds.has("deleted") || (kinds.has("archived") && !late)) {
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
	// Coming back to the app: what was heard before its own read began is in that read. A reset
	// says nothing of when what was missed happened, so it is always read here.
	const covering = readingAll;
	if (
		!reset &&
		read &&
		covering &&
		Date.now() - covering.at < COVERS_MS &&
		changedAt < covering.at
	) {
		if (await covering.ok) {
			read = false;
			for (const id of renamed) convs.forgetTitle(id);
		}
	}
	let failed = false;
	if (read) {
		const revision = convs.revision;
		let head: Awaited<ReturnType<typeof listChats>> | undefined;
		try {
			head = await listChats({ limit: headLimit(convs.list.length) });
		} catch {
			// The list stays, and so do the titles set here, until a read answers.
			failed = true;
		}
		// Changed here while the read was out, or a rename began: its answer may be behind.
		if (convs.revision !== revision || chatsHeld()) return false;
		if (head) {
			for (const id of renamed) convs.forgetTitle(id);
			convs.follow(head);
		}
	}
	if (projects) projectsChanged();
	if (sessions) chatsChanged();
	return failed ? "failed" : true;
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
			backingOff = false;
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
		backingOff = false;
		readAt = 0;
		failures = 0;
		readingAll = undefined;
		unarchived.clear();
	};
}
