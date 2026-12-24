/**
 * The one stream of a tab to `GET /api/v3/events`, so that lists are read when something changed
 * rather than every few seconds. It is open only while something subscribes and the tab is shown.
 *
 * The stream says ids and states and keeps no history: after every connection, and after a gap,
 * subscribers are told to read everything again (`resync`). `healthy` says that a snapshot with
 * agent sessions is in and the stream is being heard; whoever slows a poll down for the stream
 * must go back to its usual speed when it is not (`feedCovers`).
 *
 * Over HTTP/1.1 it stays closed and the polls do all the work: a browser then has six connections
 * per host for all its windows, and two windows with a reply each would leave none for a save.
 */
import { browser } from "$app/env";
import { flagCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { onAppResume } from "#lib/utils/appResume.ts";
import { base } from "#lib/utils/base.ts";

export type FeedEvent =
	| { kind: "resync" }
	| { kind: "conversation"; conversationId: string; change: string }
	| { kind: "agent"; computerId: string; agentId: string; state: string }
	| { kind: "agent_approval"; computerId: string; agentId: string; state: string }
	| { kind: "computer"; computerId: string }
	/** An approval of a chat, browsing ones included, opened or closed. */
	| { kind: "approval" }
	| { kind: "schedule_run" };

/** How often a list is still read while the stream is healthy: what it does not announce. */
export const FEED_SLOW_MS = 60_000;
/** How long a connection may take to answer. */
const CONNECT_MS = 20_000;
/** The server sends something at least every 16 s: this long without a byte, it is gone. */
const SILENCE_MS = 20_000;
/** After the server ends a connection that was working, as it does every few minutes. */
const REOPEN_MS = 1000;
/** A connection that lasted less than this counts as failed, so that waits grow. */
const STABLE_MS = 10_000;
/** A connection this new is not replaced yet: `online` can fire many times over. */
const REPLACE_MIN_MS = 3000;
/** Why an attempt was dropped to be made again at once. */
const REPLACED = "replaced";
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 60_000;
/** A reopening waits up to this share longer, so that tabs do not return in the same second. */
const JITTER = 0.5;
/** What a `resync` is read after, at most, for the same reason. */
const RESYNC_SPREAD_MS = 1000;

export const eventFeed = $state({ healthy: false });

/** Computers, each with its sessions that run or wait, as the stream last said. */
const busy = new Map<string, Set<string>>();

/** Whether a computer has work under way, which is when an ask can be raised. */
export function feedBusy(computerId: string): boolean {
	return (busy.get(computerId)?.size ?? 0) > 0;
}

/** Whether a list read at `readAt` may still be left to the stream. */
export function feedCovers(readAt: number): boolean {
	return eventFeed.healthy && Date.now() - readAt < FEED_SLOW_MS;
}

/** Whether requests share a connection (HTTP/2 and later). Unknown, as from a cached page, is no. */
function sharesConnection(): boolean {
	const entries = [
		...performance.getEntriesByType("navigation"),
		...performance.getEntriesByType("resource"),
	] as PerformanceResourceTiming[];
	const known = entries.find(
		(entry) =>
			entry.nextHopProtocol &&
			(entry.entryType === "navigation" || entry.name.startsWith(`${location.origin}/`))
	);
	return !!known && /^h[23]/.test(known.nextHopProtocol);
}

interface Subscription {
	listener: (event: FeedEvent) => void;
	/** Hears the stream when someone else has it open; does not open it. */
	passive: boolean;
}

const subscriptions = new Set<Subscription>();
let stopWatching: (() => void) | null = null;
let connection: AbortController | null = null;
/** The attempt that is connecting or connected, not one being waited for. */
let current: AbortController | null = null;
let currentSince = 0;
let replacing: ReturnType<typeof setTimeout> | undefined;
/** Ends a wait between two connections early. */
let wake: (() => void) | null = null;
let resyncing: ReturnType<typeof setTimeout> | undefined;

/** Tells subscribers to read everything, a moment from now. */
function resync() {
	if (resyncing) return;
	const wait = Math.floor(Math.random() * RESYNC_SPREAD_MS);
	if (!wait) return emit({ kind: "resync" });
	resyncing = setTimeout(() => {
		resyncing = undefined;
		emit({ kind: "resync" });
	}, wait);
}

function emit(event: FeedEvent) {
	for (const { listener } of [...subscriptions]) {
		try {
			listener(event);
		} catch {
			// One store's failure must not keep the others from hearing.
		}
	}
}

function open() {
	if (connection || document.hidden || !sharesConnection()) return;
	connection = new AbortController();
	void follow(connection.signal);
}

function close() {
	connection?.abort();
	connection = null;
	clearReplacing();
	clearTimeout(resyncing);
	resyncing = undefined;
	eventFeed.healthy = false;
	busy.clear();
}

function clearReplacing() {
	clearTimeout(replacing);
	replacing = undefined;
}

/** Drops the current attempt for a new one, once it is old enough. The failures so far stay. */
function replace() {
	if (!current || replacing) return;
	const attempt = current;
	const wait = currentSince + REPLACE_MIN_MS - Date.now();
	if (wait <= 0) return attempt.abort(REPLACED);
	replacing = setTimeout(() => {
		replacing = undefined;
		attempt.abort(REPLACED);
	}, wait);
}

export function subscribeFeed(
	listener: (event: FeedEvent) => void,
	{ passive = false }: { passive?: boolean } = {}
): () => void {
	if (!browser) return () => undefined;
	const subscription = { listener, passive };
	subscriptions.add(subscription);
	if (!passive && !stopWatching) {
		const onVisibility = () => (document.hidden ? close() : open());
		document.addEventListener("visibilitychange", onVisibility);
		// Another network: the connection may be dead without saying so.
		window.addEventListener("online", replace);
		const offResume = onAppResume(() => wake?.());
		stopWatching = () => {
			document.removeEventListener("visibilitychange", onVisibility);
			window.removeEventListener("online", replace);
			offResume();
		};
		open();
	}
	return () => {
		subscriptions.delete(subscription);
		if ([...subscriptions].some((s) => !s.passive)) return;
		stopWatching?.();
		stopWatching = null;
		close();
	};
}

/**
 * Runs `read` one at a time, and once more when asked while it runs, so that a burst of events
 * costs two reads and nothing that came meanwhile is missed.
 */
export function coalesced(read: () => Promise<unknown>) {
	let running: Promise<void> | null = null;
	let again = false;
	return {
		busy: () => running !== null,
		run(): Promise<void> {
			again = true;
			return (running ??= (async () => {
				try {
					while (again) {
						again = false;
						await read();
					}
				} finally {
					running = null;
				}
			})());
		},
	};
}

/** One event of the stream. Answers whether it was the snapshot. */
function take(raw: string): boolean {
	let kind = "";
	let text = "";
	for (const line of raw.split("\n")) {
		if (line.startsWith("event: ")) kind = line.slice(7);
		else if (line.startsWith("data: ")) text += line.slice(6);
	}
	if (!kind) return false;
	let data: Record<string, unknown>;
	try {
		data = JSON.parse(text) as Record<string, unknown>;
	} catch {
		return false;
	}
	switch (kind) {
		case "snapshot": {
			const agents = data.agents as
				{ computerId: string; agentId: string; state: string }[] | undefined;
			busy.clear();
			for (const agent of agents ?? []) note(agent.computerId, agent.agentId, agent.state);
			// Without them (an older server, an old sign-in) agents are not announced.
			eventFeed.healthy = agents !== undefined;
			resync();
			return true;
		}
		case "reauth_required":
			eventFeed.healthy = false;
			flagCodeReauth();
			break;
		case "agent": {
			const { computerId, agentId, state } = data as Record<string, string>;
			note(computerId, agentId, state);
			emit({ kind, computerId, agentId, state });
			break;
		}
		case "agent_approval": {
			const { computerId, agentId, state } = data as Record<string, string>;
			emit({ kind, computerId, agentId, state });
			break;
		}
		case "conversation": {
			const { conversationId, change } = data as Record<string, string>;
			emit({ kind, conversationId, change });
			break;
		}
		case "computer":
			emit({ kind, computerId: data.computerId as string });
			break;
		case "approval":
		case "schedule_run":
			emit({ kind });
			break;
	}
	return false;
}

function note(computerId: string, agentId: string, state: string) {
	const sessions = busy.get(computerId) ?? new Set<string>();
	if (state === "running" || state === "waiting_approval") sessions.add(agentId);
	else sessions.delete(agentId);
	busy.set(computerId, sessions);
}

async function follow(signal: AbortSignal) {
	let failures = 0;
	while (!signal.aborted) {
		const attempt = new AbortController();
		current = attempt;
		currentSince = Date.now();
		const drop = () => attempt.abort();
		signal.addEventListener("abort", drop);
		let silent = false;
		let quiet = setTimeout(drop, CONNECT_MS);
		const heard = () => {
			clearTimeout(quiet);
			quiet = setTimeout(() => {
				silent = true;
				drop();
			}, SILENCE_MS);
		};
		let openedAt: number | null = null;
		let retryAfterMs = 0;
		try {
			const response = await fetch(`${base}/api/v3/events`, {
				headers: { accept: "text/event-stream" },
				cache: "no-store",
				signal: attempt.signal,
			});
			if (!response.ok || !response.body) {
				retryAfterMs = (Number(response.headers.get("retry-after")) || 0) * 1000;
				void response.body?.cancel();
			} else {
				heard();
				const reader = response.body.getReader();
				const decoder = new TextDecoder();
				let buffer = "";
				for (;;) {
					const { done, value } = await reader.read();
					if (done || signal.aborted) break;
					heard();
					buffer += decoder.decode(value, { stream: true });
					let start = 0;
					for (let end; (end = buffer.indexOf("\n\n", start)) !== -1; start = end + 2) {
						if (take(buffer.slice(start, end))) openedAt = Date.now();
					}
					buffer = buffer.slice(start);
				}
			}
		} catch {
			// The network, or a silent connection dropped: open it again.
		} finally {
			clearTimeout(quiet);
			signal.removeEventListener("abort", drop);
			if (current === attempt) {
				current = null;
				// It ended by itself: the one that follows is new anyway.
				clearReplacing();
			}
		}
		if (signal.aborted) return;
		const wasHealthy = eventFeed.healthy;
		eventFeed.healthy = false;
		busy.clear();
		// Nothing was heard for a while: read now rather than at the next tick.
		if (silent && wasHealthy) resync();
		const stable = openedAt !== null && Date.now() - openedAt >= STABLE_MS;
		if (stable) failures = 0;
		if (attempt.signal.reason === REPLACED) continue;
		if (!stable) failures += 1;
		const wait = failures
			? Math.max(retryAfterMs, Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS))
			: REOPEN_MS;
		// Longer only: a `retry-after` is never cut short.
		const delay = wait * (1 + Math.random() * JITTER);
		await new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(pause);
				signal.removeEventListener("abort", done);
				if (wake === early) wake = null;
				resolve();
			};
			// Told how long to wait: coming back to the app does not shorten it.
			const early = () => {
				if (!retryAfterMs) done();
			};
			const pause = setTimeout(done, delay);
			signal.addEventListener("abort", done);
			wake = early;
		});
	}
}
