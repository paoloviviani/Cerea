/**
 * The approvals and questions waiting on the user's paired computers, read once per page.
 *
 * Every surface that shows them (the app-wide bar, /code's inbox, a chat's session cards
 * and its one-line notice) subscribes here, so there is one poller and at most one tail
 * stream per waiting session however many components are mounted. The answer paths live
 * here too: an ask answered anywhere is dismissed for every surface at once.
 */
import { untrack } from "svelte";
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import { browser } from "$app/env";
import { m } from "#lib/paraglide/messages.js";
import { visibleInterval } from "#lib/utils/visibleInterval.ts";
import { replyOutcome } from "#lib/utils/permissionReply.ts";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import {
	listPendingApprovals,
	respondPermission,
	respondQuestion,
	getAgent,
	type PendingPermission,
	type PendingQuestion,
} from "#lib/codeApi.ts";
import { codeAgentStream } from "#lib/codeAgentStream.ts";
import { CodeApiError } from "#lib/code/client.ts";
import type { ElicitationAction, ElicitationValue } from "#lib/types/McpElicitation.ts";
import { MessageElicitationUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";

interface CodeAskBase {
	key: string;
	deviceId: string;
	deviceName: string;
	sessionId: string;
	workspaceId: string;
	sessionTitle: string;
	/** The top-level session, when a subagent asks. */
	rootId?: string;
}
export type CodePermissionAsk = CodeAskBase & {
	kind: "permission";
	request: PendingPermission["request"];
};
export type CodeQuestionAsk = CodeAskBase & {
	kind: "question";
	request: PendingQuestion["request"];
};
export type CodeAsk = CodePermissionAsk | CodeQuestionAsk;

const POLL_MS = 8000;
/** A user has a limited number of streams: the other waiting sessions rely on the poll. */
const MAX_TAILS = 2;
/** How many reads in a row may miss an ask, on a computer whose list is not whole, before it goes. */
const MISSED_READS = 3;

export const codeAsks = $state<{
	items: CodeAsk[];
	/** A first read has answered (or there was nothing to ask). */
	loaded: boolean;
	/** `device:root` → the root session's permission mode, for a subagent's ask. */
	rootModes: Record<string, string>;
}>({ items: [], loaded: false, rootModes: {} });

/** Whether an ask belongs to a session: its own, or one of its subagents'. */
export function isAskOf(ask: CodeAsk, deviceId: string, sessionId: string): boolean {
	return ask.deviceId === deviceId && (ask.sessionId === sessionId || ask.rootId === sessionId);
}

let users = 0;
let stopAll: (() => void) | null = null;
let fetchSeq = 0;
/** The tail streams of waiting sessions (`device:session` → its abort). */
const tails = new Map<string, AbortController>();
/** Sessions another surface already streams (the side panel): no second tail for them. */
const streamedElsewhere = new SvelteMap<string, number>();

/** Sessions whose side panel holds the history, so its asks can be answered there: the ask ids
 * that stream has delivered, with the stream that owns the entry. */
const answersHere = new SvelteMap<string, { owner: symbol; ids: SvelteSet<string> }>();

/** Whether the side panel answers for this session now (and, given a request id, for that ask):
 * only once its history is in, not while it is connecting or rebuilding, not once it gave up. */
export function isAnsweredInPanel(
	deviceId: string,
	sessionId: string,
	requestId?: string
): boolean {
	const panel = answersHere.get(`${deviceId}:${sessionId}`);
	return !!panel && (requestId === undefined || panel.ids.has(requestId));
}
/** Asks answered here or seen answered, by the newest read that had started by then: that read
 * and any older one may still list them. */
const answered = new Map<string, number>();
/** Asks kept although a list that was not whole missed them: how many times in a row. */
const missed = new Map<string, number>();

/** Paired computers that could answer: pending rows and offline ones have nothing to ask. */
function eligibleDevices() {
	return codeDeviceList.devices.filter((d) => d.status === "paired" && d.online !== false);
}

function toItems(
	deviceId: string,
	deviceName: string,
	pending: { permissions: PendingPermission[]; questions: PendingQuestion[] }
): CodeAsk[] {
	const base = (ask: PendingPermission | PendingQuestion) => ({
		deviceId,
		deviceName,
		sessionId: ask.sessionId,
		workspaceId: ask.workspaceId,
		sessionTitle: ask.sessionTitle || ask.sessionId,
		...(ask.rootId ? { rootId: ask.rootId } : {}),
	});
	return [
		...(pending.permissions ?? []).map((p): CodeAsk => ({
			...base(p),
			kind: "permission",
			key: `${deviceId}:${p.sessionId}:perm:${p.request.id}`,
			request: p.request,
		})),
		...(pending.questions ?? []).map((q): CodeAsk => ({
			...base(q),
			kind: "question",
			key: `${deviceId}:${q.sessionId}:que:${q.request.id}`,
			request: q.request,
		})),
	];
}

/** The read under way, and when it began. */
let reading: { seq: number; since: number } | null = null;
/** A slow computer's answer is waited for this long before the next poll replaces the read. */
const READ_MS = 40_000;

/** A poll: a read under way goes on, or a computer slower than the poll would never be heard. */
function pollCodeAsks(): void {
	if (reading && Date.now() - reading.since < READ_MS) return;
	void refreshCodeAsks();
}

export async function refreshCodeAsks(): Promise<void> {
	// A hidden tab asks nothing; the visibility handler re-reads on return.
	if (!browser || document.hidden || users === 0) return;
	const seq = ++fetchSeq;
	reading = { seq, since: Date.now() };
	const devices = untrack(eligibleDevices);
	const settled = await Promise.allSettled(
		devices.map(async (d) => ({ device: d, pending: await listPendingApprovals(d.id) }))
	);
	if (reading?.seq === seq) reading = null;
	if (seq !== fetchSeq) return;
	for (const [key, at] of answered) if (at < seq) answered.delete(key);
	const next: CodeAsk[] = [];
	for (const result of settled) {
		// An unreachable computer reads as "nothing pending", never a failure:
		// the next tick re-asks.
		if (result.status !== "fulfilled") continue;
		const { device, pending } = result.value;
		const listed = toItems(device.id, device.name, pending);
		next.push(...listed);
		const keys = new Set(listed.map((item) => item.key));
		for (const item of untrack(() => codeAsks.items)) {
			if (item.deviceId !== device.id) continue;
			const times = keys.has(item.key) ? 0 : (missed.get(item.key) ?? 0) + 1;
			if (times === 0 || pending.complete !== false || times > MISSED_READS) {
				missed.delete(item.key);
			} else {
				missed.set(item.key, times);
				next.push(item);
			}
		}
	}
	// Stable order: a poll tick must not reshuffle the cards someone is reading.
	next.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	codeAsks.items = next.filter((item) => !answered.has(item.key));
	codeAsks.loaded = true;
	void refreshRootModes(next, seq);
	syncTails();
}

/**
 * The first-turn chip needs each asking subagent's ROOT mode, which the pending items
 * don't carry: one snapshot read per distinct root, redone every poll.
 */
async function refreshRootModes(list: CodeAsk[], seq: number) {
	const roots = new Map<string, { deviceId: string; rootId: string }>();
	for (const item of list) {
		if (item.kind !== "permission" || !item.rootId || item.rootId === item.sessionId) continue;
		roots.set(`${item.deviceId}:${item.rootId}`, {
			deviceId: item.deviceId,
			rootId: item.rootId,
		});
	}
	const settled = await Promise.allSettled(
		[...roots].map(async ([key, { deviceId, rootId }]) => {
			const detail = await getAgent(deviceId, rootId);
			return { key, mode: detail.agent?.permissionMode ?? null };
		})
	);
	if (seq !== fetchSeq) return;
	const modes: Record<string, string> = {};
	for (const result of settled) {
		if (result.status === "fulfilled" && result.value.mode) {
			modes[result.value.key] = result.value.mode;
		}
	}
	codeAsks.rootModes = modes;
}

export function dismissCodeAsk(key: string) {
	answered.set(key, fetchSeq);
	codeAsks.items = codeAsks.items.filter((item) => item.key !== key);
	syncTails();
}

/** An ask answered here: the list is read again at once. The read starts first, so that the
 * dismissal also covers what it may still list. */
function settle(key: string) {
	void refreshCodeAsks();
	dismissCodeAsk(key);
}

/**
 * Tail a waiting session's own stream, for a few of them while the tab is shown: a
 * replied/resolved frame for a listed ask dismisses it the moment it is answered anywhere, and a
 * `reset` (the computer's process restarted) re-reads rather than trusting stale ids.
 */
function syncTails() {
	const wanted = new Map<string, CodeAsk>();
	for (const item of document.hidden ? [] : untrack(() => codeAsks.items)) {
		const streamed = [item.sessionId, item.rootId].some(
			(id) => id && untrack(() => streamedElsewhere.has(`${item.deviceId}:${id}`))
		);
		const tailKey = `${item.deviceId}:${item.sessionId}`;
		if (!streamed && !wanted.has(tailKey)) wanted.set(tailKey, item);
	}
	for (const [tailKey, abort] of tails) {
		if (!wanted.has(tailKey)) {
			abort.abort();
			tails.delete(tailKey);
		}
	}
	for (const [tailKey, item] of wanted) {
		if (tails.size >= MAX_TAILS) break;
		if (tails.has(tailKey)) continue;
		const abort = new AbortController();
		tails.set(tailKey, abort);
		void tailSession(item.deviceId, item.sessionId, abort.signal);
	}
}

/** The asks a frame carries: asked or settled. */
const asksOf = (update: AgentStreamUpdate) =>
	update.type === "transcript"
		? (update.asks ?? [])
		: update.type === MessageUpdateType.Elicitation
			? [update]
			: [];

/** A resolved ask from any stream of a session dismisses the one it answers. */
function noteFrame(deviceId: string, sessionId: string, update: AgentStreamUpdate) {
	for (const ask of asksOf(update)) {
		if (ask.subtype !== MessageElicitationUpdateType.Resolved) continue;
		const found = untrack(() =>
			codeAsks.items.find(
				(item) => isAskOf(item, deviceId, sessionId) && item.request.id === ask.elicitationId
			)
		);
		if (found) dismissCodeAsk(found.key);
	}
}

async function tailSession(deviceId: string, sessionId: string, signal: AbortSignal) {
	try {
		for await (const update of codeAgentStream(deviceId, sessionId, signal, {
			background: true,
		})) {
			if (signal.aborted) return;
			if (update.type === "reset") {
				// Followed again if the re-read still lists its ask.
				tails.delete(`${deviceId}:${sessionId}`);
				void refreshCodeAsks();
				return;
			}
			noteFrame(deviceId, sessionId, update);
		}
	} catch {
		// A failed tail keeps the poll as the backstop.
	}
}

/**
 * The side panel streams a session itself: pass its frames through here, so an answer given
 * there clears everywhere at once and no second stream is opened for it.
 */
export async function* watchCodeAsks(
	deviceId: string,
	sessionId: string,
	stream: AsyncGenerator<AgentStreamUpdate>
): AsyncGenerator<AgentStreamUpdate> {
	const key = `${deviceId}:${sessionId}`;
	untrack(() => streamedElsewhere.set(key, (streamedElsewhere.get(key) ?? 0) + 1));
	syncTails();
	let reading: ReturnType<typeof setTimeout> | null = null;
	const owner = Symbol();
	const received = new Set<string>();
	/** This stream's published entry, while it answers. */
	let panel: SvelteSet<string> | null = null;
	const stopAnswering = () => {
		panel = null;
		untrack(() => {
			if (answersHere.get(key)?.owner === owner) answersHere.delete(key);
		});
	};
	try {
		for await (const update of stream) {
			noteFrame(deviceId, sessionId, update);
			if (update.type === "reset") {
				received.clear();
				stopAnswering();
			} else if (update.type === "historyDone" && !panel) {
				const ids = new SvelteSet(received);
				panel = ids;
				untrack(() => answersHere.set(key, { owner, ids }));
			}
			for (const ask of asksOf(update)) {
				if (ask.subtype !== MessageElicitationUpdateType.Request) continue;
				const id = ask.request.elicitationId;
				received.add(id);
				untrack(() => panel?.add(id));
				// A new ask: listed now rather than at the next tick.
				reading ??= setTimeout(() => {
					reading = null;
					void refreshCodeAsks();
				}, 300);
			}
			yield update;
		}
	} finally {
		if (reading) clearTimeout(reading);
		stopAnswering();
		untrack(() => {
			const left = (streamedElsewhere.get(key) ?? 1) - 1;
			if (left > 0) streamedElsewhere.set(key, left);
			else streamedElsewhere.delete(key);
		});
		syncTails();
	}
}

/** Subscribe for a component's lifetime; call the result to release. */
export function useCodeAsks(): () => void {
	if (!browser) return () => undefined;
	users += 1;
	if (users === 1) {
		stopAll = $effect.root(() => {
			// Read as soon as there is a computer to ask, and again when the set changes
			// (the device list may land after the first subscriber).
			const eligible = $derived(
				eligibleDevices()
					.map((d) => d.id)
					.join(",")
			);
			$effect(() => {
				void eligible;
				untrack(() => void refreshCodeAsks());
			});
			// A hidden tab holds no streams.
			document.addEventListener("visibilitychange", syncTails);
			// Stops while the tab is hidden; re-reads the moment it is shown again.
			const stopPoll = visibleInterval(pollCodeAsks, POLL_MS);
			return () => {
				document.removeEventListener("visibilitychange", syncTails);
				stopPoll();
			};
		});
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		users -= 1;
		if (users > 0) return;
		stopAll?.();
		stopAll = null;
		fetchSeq += 1;
		reading = null;
		for (const abort of tails.values()) abort.abort();
		tails.clear();
		answered.clear();
		missed.clear();
		codeAsks.items = [];
		codeAsks.loaded = false;
		codeAsks.rootModes = {};
	};
}

/** An ask that changed under the answer is read again, to be shown as it now is. */
function rereadIfChanged(err: unknown): void {
	if (err instanceof CodeApiError && err.code === "approval_changed") void refreshCodeAsks();
}

/**
 * Answer a permission: the card's buttons map onto the daemon's `permission.reply` words. A
 * subagent's ask answers through its root with the child session, and a relay card carries
 * its ticket (ADR 0121): the answer is for the card as shown.
 */
export async function answerCodePermission(
	item: CodePermissionAsk,
	action: ElicitationAction,
	scope?: "always"
): Promise<{ ok: boolean; error?: string }> {
	try {
		const decision = action === "accept" ? (scope === "always" ? "always" : "once") : "reject";
		const ticket = (item.request.metadata?.relay as { ticket?: string } | undefined)?.ticket;
		const child = item.rootId && item.rootId !== item.sessionId ? item.sessionId : undefined;
		const { shown } = item.request as { shown?: string };
		const rest: [string?, string?, string?] = shown
			? [child, ticket, shown]
			: ticket
				? [child, ticket]
				: child
					? [child]
					: [];
		await respondPermission(
			item.deviceId,
			child && item.rootId ? item.rootId : item.sessionId,
			item.request.id,
			decision,
			...rest
		);
		settle(item.key);
		return { ok: true };
	} catch (err) {
		const outcome = replyOutcome(err, m["code.inbox.could_not_answer"]());
		if (outcome.ok) dismissCodeAsk(item.key);
		else rereadIfChanged(err);
		return outcome;
	}
}

/** Answer a question: `content` keys are `q0`, `q1`, … in question order. */
export async function answerCodeQuestion(
	item: CodeQuestionAsk,
	action: ElicitationAction,
	content?: Record<string, ElicitationValue>
): Promise<{ ok: boolean; error?: string }> {
	try {
		const answers = content
			? Object.keys(content)
					.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
					.map((key) => {
						const value = content[key];
						return (Array.isArray(value) ? value : [value]).map(String);
					})
			: undefined;
		const decision = action === "accept" ? "accept" : "decline";
		const { shown } = item.request as { shown?: string };
		const child = item.rootId && item.rootId !== item.sessionId ? item.sessionId : undefined;
		const rest: [string?, string?] = shown ? [child, shown] : child ? [child] : [];
		await respondQuestion(
			item.deviceId,
			child && item.rootId ? item.rootId : item.sessionId,
			item.request.id,
			decision,
			answers,
			...rest
		);
		settle(item.key);
		return { ok: true };
	} catch (err) {
		rereadIfChanged(err);
		return {
			ok: false,
			error: err instanceof Error ? err.message : m["code.inbox.could_not_answer_question"](),
		};
	}
}
