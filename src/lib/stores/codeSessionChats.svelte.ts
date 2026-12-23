/**
 * Which chat started (or last prompted) each coding-agent session, as the server keeps it
 * (`GET /api/v2/code/session-chats`). Memory only, one person's: dropped on sign-out, another
 * account and a stale sign-in (`codeTreeCache`, which calls `clearSessionChats`).
 *
 * A session is "asked about" once a read that began after the client first saw it has answered:
 * until then the sidebar does not list it, so a chat's new session never shows as standalone.
 * The link is written once the prompt is sent, so a session first seen while a chat is generating
 * is held back longer: an answer without its link is asked for again, for `SESSION_HOLD_MS`.
 */
import { listSessionChats } from "#lib/codeApi.ts";
import { onCodeReauth } from "#lib/stores/codeReauth.svelte.ts";

export const SESSION_CHATS_RETRY_MS = 30_000;
export const SESSION_HOLD_MS = 30_000;
export const SESSION_HOLD_RETRY_MS = 5_000;

export const sessionChats = $state<{
	/** `${deviceId}:${sessionId}` → conversation id. */
	links: Record<string, string>;
	/** Sessions a finished read covered. */
	asked: Record<string, true>;
	/** Sessions first seen while a chat was generating and not linked yet, by when. */
	held: Record<string, number>;
	/** The last read failed: unasked sessions are shown rather than held back. */
	failed: boolean;
}>({ links: {}, asked: {}, held: {}, failed: false });

let generation = 0;
let inflight: Promise<void> | null = null;
/** Sessions seen since the running read began: it may not cover them. */
const wanted = new Set<string>();
/** A change (focus, a chat that ended) arrived while a read was running. */
let again = false;
let retry: ReturnType<typeof setTimeout> | null = null;
let holdRetry: ReturnType<typeof setTimeout> | null = null;
/** Every session ever noted: only a first sighting can start a hold. */
const seen = new Set<string>();

function disarm() {
	if (retry) clearTimeout(retry);
	retry = null;
}

function disarmHold() {
	if (holdRetry) clearTimeout(holdRetry);
	holdRetry = null;
}

/** Ask again in a few seconds while a session is held. */
function armHold() {
	if (holdRetry || Object.keys(sessionChats.held).length === 0) return;
	holdRetry = setTimeout(() => {
		holdRetry = null;
		if (typeof document !== "undefined" && document.hidden) armHold();
		else void refreshSessionChats();
	}, SESSION_HOLD_RETRY_MS);
}

/** After an answer: a held session that is linked now, or has waited long enough, is let go. */
function settleHeld() {
	const now = Date.now();
	for (const [key, since] of Object.entries(sessionChats.held)) {
		if (key in sessionChats.links || now - since >= SESSION_HOLD_MS) delete sessionChats.held[key];
	}
	armHold();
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
		settleHeld();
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

/**
 * A chat was archived, unarchived or deleted: its link comes or goes with it, so read again.
 * Nothing to do while no session has been asked about: the first read will be current.
 */
export function chatsChanged(): void {
	if (inflight || Object.keys(sessionChats.asked).length > 0) void refreshSessionChats();
}

/**
 * The sessions the trees show now: reads when one of them was not asked about. `generating` says
 * that a chat's answer is being written, so a session appearing now may be that chat's.
 */
export function noteSessions(keys: string[], generating = false): void {
	for (const key of keys) {
		if (seen.has(key)) continue;
		seen.add(key);
		if (generating && !(key in sessionChats.asked)) sessionChats.held[key] = Date.now();
	}
	const fresh = keys.filter((key) => !(key in sessionChats.asked));
	if (fresh.length === 0) return;
	for (const key of fresh) wanted.add(key);
	// After a failure the retry (or a focus) reads; a new session does not hurry it.
	if (!sessionChats.failed && !inflight) void refreshSessionChats();
}

/**
 * Listed as standalone: asked about (or unaskable) and in no chat. `chain` is the session and the
 * ones it came from (`spawnChain`): a session spawned by a chat's session is that chat's.
 */
export function isStandalone(key: string, chain: string[] = [key]): boolean {
	if (chain.some((at) => at in sessionChats.links)) return false;
	if (sessionChats.failed) return true;
	return key in sessionChats.asked && !chain.some((at) => at in sessionChats.held);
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
	seen.clear();
	disarm();
	disarmHold();
	sessionChats.links = {};
	sessionChats.asked = {};
	sessionChats.held = {};
	sessionChats.failed = false;
}

onCodeReauth(clearSessionChats);
