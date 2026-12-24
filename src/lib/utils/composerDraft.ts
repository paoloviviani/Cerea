/**
 * Unsent composer text, kept on this device only.
 *
 * Both composers — chat's `ChatInput` (keyed per conversation) and the /code
 * agent composer (keyed per device+agent) — persist their draft here, in
 * `localStorage`, so an unsent message survives reloads and navigation.
 * Nothing here ever leaves the device: no server round-trip, no sync.
 * Attachments, the model picker and every other composer state are
 * deliberately not persisted.
 *
 * Every access is guarded: storage may be unavailable (private mode) or full,
 * and neither must ever break the composer. Writes over the size cap are
 * truncated rather than refused, so a long paste degrades to a shorter
 * restored draft instead of losing the whole one.
 */

/** Storage prefix. Keys are `${PREFIX}${scope}:${id}` — see the key helpers. */
export const COMPOSER_DRAFT_PREFIX = "cerea:composer-draft:";

/**
 * Longest draft kept, in characters (~40KB as UTF-16). A paste longer than
 * this still restores its head; the cap only bounds what one key may hold so
 * quota errors stay unreachable in practice.
 */
export const COMPOSER_DRAFT_MAX_CHARS = 20_000;

/** Idle time after the last keystroke before the draft is written. */
export const COMPOSER_DRAFT_DEBOUNCE_MS = 400;

/** Chat's key: one draft per conversation, plus `home` before one exists. */
export function chatDraftKey(conversationId?: string | null): string {
	return `${COMPOSER_DRAFT_PREFIX}chat:${conversationId || "home"}`;
}

/** The /code agent composer's key: one draft per device+agent. */
export function codeDraftKey(deviceId: string, agentId: string): string {
	return `${COMPOSER_DRAFT_PREFIX}code:${deviceId}:${agentId}`;
}

/** The stored draft, or null when there is none (or storage is unreadable). */
export function readComposerDraft(key: string): string | null {
	try {
		const stored = typeof localStorage === "undefined" ? null : localStorage.getItem(key);
		if (!stored) return null;
		return stored;
	} catch {
		return null;
	}
}

/** Drafts this tab knows to hold pasted or quoted text. */
const heldPasted = new Set<string>();

/**
 * While `pasted`, every save of the draft under `key` writes its marker again: another tab on the
 * same session may have removed it.
 */
export function holdDraftPasted(key: string, pasted: boolean): void {
	if (pasted) heldPasted.add(key);
	else heldPasted.delete(key);
}

/** Stores the draft, truncated to the cap. Never throws. */
export function writeComposerDraft(key: string, text: string): void {
	try {
		if (typeof localStorage === "undefined") return;
		if (!text) {
			localStorage.removeItem(key);
			return;
		}
		const capped =
			text.length > COMPOSER_DRAFT_MAX_CHARS ? text.slice(0, COMPOSER_DRAFT_MAX_CHARS) : text;
		localStorage.setItem(key, capped);
		if (heldPasted.has(key)) writeDraftPasted(key);
	} catch {
		// Quota or unavailable storage: the composer keeps working, the draft
		// just does not survive a reload.
	}
}

/** Beside a draft's key: the draft holds pasted or quoted text. Removed with the draft. */
const PASTED_SUFFIX = "#pasted";

export function writeDraftPasted(key: string): void {
	try {
		if (typeof localStorage === "undefined") return;
		localStorage.setItem(`${key}${PASTED_SUFFIX}`, "1");
	} catch {
		// As for the draft itself.
	}
}

export function readDraftPasted(key: string): boolean {
	return readComposerDraft(`${key}${PASTED_SUFFIX}`) !== null;
}

/** Drops the stored draft, e.g. after a send landed. Never throws. */
export function clearComposerDraft(key: string): void {
	try {
		if (typeof localStorage === "undefined") return;
		localStorage.removeItem(key);
		localStorage.removeItem(`${key}${PASTED_SUFFIX}`);
	} catch {
		// Unavailable storage: nothing stored, nothing to clear.
	}
}

/** Whether a draft is the sent text, which storage may have cut at the cap. */
export function isSentDraft(draft: string, sent: string): boolean {
	const whole = draft.trim();
	return whole === sent.trim() || whole === sent.slice(0, COMPOSER_DRAFT_MAX_CHARS).trim();
}

/**
 * Drops the stored draft after a send of `sent` landed, but only while the
 * stored text is that same text. A composer that waits for the send (the agent
 * composer) keeps showing it, so leaving mid-send lands it under its key; the
 * composer's own clear then misses, because it is gone or shows another key.
 * Newer text stored under the key since is a different message and stays.
 */
export function clearSentComposerDraft(key: string, sent: string): void {
	const stored = readComposerDraft(key);
	if (stored !== null && isSentDraft(stored, sent)) clearComposerDraft(key);
}

/**
 * Drops every stored draft. Called on sign-out, before the `POST /logout` —
 * drafts are per-device state, and on a shared browser the next person must
 * not see the previous person's unsent text. Never throws; keys outside the
 * prefix (theme, MCP selections, …) are left alone.
 */
export function clearAllComposerDrafts(): void {
	heldPasted.clear();
	try {
		if (typeof localStorage === "undefined") return;
		for (const key of Object.keys(localStorage)) {
			if (key.startsWith(COMPOSER_DRAFT_PREFIX)) localStorage.removeItem(key);
		}
	} catch {
		// Unavailable storage: nothing stored, nothing to clear — and sign-out
		// itself must never fail because of this.
	}
}

/**
 * Whether a send the server did not take puts its text back in the composer. Fresh sends do, and
 * so do edits (a retry that carries new text: the edit lives nowhere else). A plain retry has no
 * text of its own, and a resume or an aborted send never refills the box.
 */
export function restoresSendText(send: {
	prompt?: string;
	isRetry?: boolean;
	resumeElicitationId?: string;
}): boolean {
	if (!send.prompt || send.resumeElicitationId) return false;
	return true;
}

/**
 * Leaving the chat before the server accepted a send aborts it, and the text has already left the
 * box. Keep it as the draft, ahead of anything typed since (`typed`: the box's text when it is
 * newer than the stored one). Keeping the same text twice adds nothing. Returns the draft.
 */
export function keepUnsentSendAsDraft(
	key: string,
	sent: string,
	typed = readComposerDraft(key) ?? ""
): string {
	if (!sent.trim()) return typed;
	const already = typed === sent || typed.startsWith(`${sent}\n\n`);
	const kept = already ? typed : typed.trim() ? `${sent}\n\n${typed}` : sent;
	writeComposerDraft(key, kept);
	return kept;
}

/**
 * Takes a text kept by `keepUnsentSendAsDraft` out of the draft again, wherever it now stands as a
 * whole block: others may have been put ahead of it since. Returns the draft.
 */
export function dropUnsentDraft(
	key: string,
	sent: string,
	typed = readComposerDraft(key) ?? ""
): string {
	let rest = "";
	if (!isSentDraft(typed, sent)) {
		const blocks = `\n\n${typed}\n\n`;
		const block = `\n\n${sent}\n\n`;
		const at = blocks.indexOf(block);
		if (at < 0) {
			clearSentComposerDraft(key, sent);
			return typed;
		}
		rest = `${blocks.slice(0, at)}\n\n${blocks.slice(at + block.length)}`.slice(2, -2);
	}
	if (rest) writeComposerDraft(key, rest);
	else clearComposerDraft(key);
	return rest;
}
