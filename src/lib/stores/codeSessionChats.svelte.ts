/**
 * Which chat started (or last prompted) each coding-agent session, as the server keeps it
 * (`GET /api/v2/code/session-chats`). Memory only, one person's: dropped on sign-out, another
 * account and a stale sign-in (`codeTreeCache`, which calls `clearSessionChats`).
 *
 * A session is "asked about" once a read that began after the client first saw it has answered:
 * until then the sidebar does not list it, so a chat's new session never shows as standalone.
 */
import { listSessionChats } from "#lib/codeApi.ts";
import { onCodeReauth } from "#lib/stores/codeReauth.svelte.ts";

export const SESSION_CHATS_RETRY_MS = 30_000;

export const sessionChats = $state<{
	/** `${deviceId}:${sessionId}` → conversation id. */
	links: Record<string, string>;
	/** Sessions a finished read covered. */
	asked: Record<string, true>;
	/** The last read failed: unasked sessions are shown rather than held back. */
	failed: boolean;
}>({ links: {}, asked: {}, failed: false });

let generation = 0;
let inflight: Promise<void> | null = null;
/** Sessions seen since the running read began: it may not cover them. */
const wanted = new Set<string>();
/** A change (focus, a chat that ended) arrived while a read was running. */
let again = false;
let retry: ReturnType<typeof setTimeout> | null = null;

function disarm() {
	if (retry) clearTimeout(retry);
	retry = null;
}

async function read(): Promise<void> {
	const gen = generation;
	const covered = [...wanted];
	wanted.clear();
	try {
		const { links } = await listSessionChats();
		if (gen !== generation) return;
		sessionChats.links = Object.fromEntries(
			links.map((l) => [`${l.deviceId}:${l.sessionId}`, l.conversationId])
		);
		for (const key of covered) sessionChats.asked[key] = true;
		sessionChats.failed = false;
		disarm();
	} catch {
		if (gen !== generation) return;
		sessionChats.failed = true;
		for (const key of covered) wanted.add(key);
		// One later try, never a loop: a focus or a finished chat also reads again.
		retry ??= setTimeout(() => {
			retry = null;
			if (typeof document === "undefined" || !document.hidden) void refreshSessionChats();
		}, SESSION_CHATS_RETRY_MS);
	}
}

/** Read the links again. A call during a read makes one more read follow it. */
export function refreshSessionChats(): Promise<void> {
	if (inflight) {
		again = true;
		return inflight;
	}
	const run = read().finally(() => {
		if (inflight !== run) return;
		inflight = null;
		const more = again || (wanted.size > 0 && !sessionChats.failed);
		again = false;
		if (more) void refreshSessionChats();
	});
	inflight = run;
	return run;
}

/** The sessions the trees show now: reads when one of them was not asked about. */
export function noteSessions(keys: string[]): void {
	const fresh = keys.filter((key) => !(key in sessionChats.asked));
	if (fresh.length === 0) return;
	for (const key of fresh) wanted.add(key);
	// After a failure the retry (or a focus) reads; a new session does not hurry it.
	if (!sessionChats.failed && !inflight) void refreshSessionChats();
}

/** Listed as standalone: asked about (or unaskable) and in no chat. */
export function isStandalone(key: string): boolean {
	if (key in sessionChats.links) return false;
	return key in sessionChats.asked || sessionChats.failed;
}

/** The sessions of one chat, as `${deviceId}:${sessionId}`. */
export function sessionsOfChat(conversationId: string): string[] {
	return Object.keys(sessionChats.links).filter(
		(key) => sessionChats.links[key] === conversationId
	);
}

export function clearSessionChats(): void {
	generation += 1;
	inflight = null;
	again = false;
	wanted.clear();
	disarm();
	sessionChats.links = {};
	sessionChats.asked = {};
	sessionChats.failed = false;
}

onCodeReauth(clearSessionChats);
