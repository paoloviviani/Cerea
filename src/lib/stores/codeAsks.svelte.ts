/**
 * The approvals and questions waiting on the user's paired computers, read once per page.
 *
 * Every surface that shows them (the app-wide bar, /code's inbox, a chat's session cards
 * and its one-line notice) subscribes here, so there is one poller and at most one tail
 * stream per waiting session however many components are mounted. The answer paths live
 * here too: an ask answered anywhere is dismissed for every surface at once.
 *
 * Each computer is read on its own: when the event stream says something about it, and by a
 * poll that is slow only for a computer the healthy stream shows with nothing under way. A
 * computer drops events when its buffer fills, which only one at work can make happen, and the
 * server then hears of the ask minutes later.
 */
import { untrack } from "svelte";
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import { browser } from "$app/env";
import { m } from "#lib/paraglide/messages.js";
import { visibleInterval } from "#lib/utils/visibleInterval.ts";
import { replyOutcome } from "#lib/utils/permissionReply.ts";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import {
	coalesced,
	eventFeed,
	feedBusy,
	feedCovers,
	subscribeFeed,
	type FeedEvent,
} from "#lib/stores/eventFeed.svelte.ts";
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
/** Bumped when the last subscriber leaves: a read begun before must not land. */
let epoch = 0;
let offFeed: (() => void) | null = null;
/** One reader per computer: at most one read of it under way. */
const readers = new Map<string, ReturnType<typeof coalesced>>();
/** When the last read of each computer that succeeded in full began. One that failed, was cut
 * off, was not whole or was thrown away leaves none, so that the next tick reads again. */
const coveredAt = new Map<string, number>();
const aborts = new Set<AbortController>();
/** The newest read of each computer whose root modes may land. */
const modesSeq = new Map<string, number>();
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

/** A read that takes longer is aborted, and the next one starts. */
const READ_MS = 40_000;

const readerOf = (deviceId: string) => {
	let reader = readers.get(deviceId);
	if (!reader) readers.set(deviceId, (reader = coalesced(() => readDevice(deviceId))));
	return reader;
};

/** Drops what belongs to computers that can no longer be asked; with none left, that is the answer. */
function prune(devices: { id: string }[]) {
	const ids = new Set(devices.map((d) => d.id));
	const items = untrack(() => codeAsks.items);
	const kept = items.filter((item) => ids.has(item.deviceId));
	if (kept.length !== items.length) codeAsks.items = kept;
	if (devices.length === 0) codeAsks.loaded = true;
}

/** Read every computer that can be asked; a slow one holds up only itself. */
export async function refreshCodeAsks(): Promise<void> {
	// A hidden tab asks nothing; the visibility handler re-reads on return.
	if (!browser || document.hidden || users === 0) return;
	const devices = untrack(eligibleDevices);
	prune(devices);
	syncTails();
	await Promise.all(devices.map((d) => readerOf(d.id).run()));
}

function refreshDevice(deviceId: string): void {
	if (!browser || document.hidden || users === 0) return;
	void readerOf(deviceId).run();
}

function pollCodeAsks(): void {
	const devices = untrack(eligibleDevices);
	prune(devices);
	syncTails();
	const asking = new Set(untrack(() => codeAsks.items).map((item) => item.deviceId));
	for (const { id } of devices) {
		// A read under way goes on, or a computer slower than the poll would never be heard.
		if (readerOf(id).busy()) continue;
		if (feedCovers(coveredAt.get(id) ?? 0) && !feedBusy(id) && !asking.has(id)) continue;
		refreshDevice(id);
	}
}

function onFeed(event: FeedEvent) {
	if (event.kind === "resync") void refreshCodeAsks();
	else if (event.kind === "agent_approval") refreshDevice(event.computerId);
}

/** Read one computer and put its answer in the list, leaving the others' as they are. */
async function readDevice(deviceId: string): Promise<void> {
	const eligible = () => untrack(eligibleDevices).find((d) => d.id === deviceId);
	if (document.hidden || users === 0 || !eligible()) return;
	const seq = ++fetchSeq;
	const began = epoch;
	const startedAt = Date.now();
	const abort = new AbortController();
	aborts.add(abort);
	const timer = setTimeout(() => abort.abort(), READ_MS);
	let pending: Awaited<ReturnType<typeof listPendingApprovals>> | null = null;
	try {
		pending = await listPendingApprovals(deviceId, { signal: abort.signal });
	} catch {
		// An unreachable computer reads as "nothing pending", never a failure:
		// the next tick re-asks.
	} finally {
		clearTimeout(timer);
		aborts.delete(abort);
	}
	const device = eligible();
	if (began !== epoch) return;
	if (device && pending && pending.complete !== false) coveredAt.set(deviceId, startedAt);
	else coveredAt.delete(deviceId);
	if (!device) return;
	// A read that was cut off learned nothing: what is listed stays.
	if (!pending && abort.signal.aborted) {
		codeAsks.loaded = true;
		return;
	}
	for (const [key, at] of answered) {
		if (at < seq && key.startsWith(`${deviceId}:`)) answered.delete(key);
	}
	const items = untrack(() => codeAsks.items);
	const next = items.filter((item) => item.deviceId !== deviceId);
	const listed = pending ? toItems(device.id, device.name, pending) : [];
	next.push(...listed);
	if (pending) {
		const keys = new Set(listed.map((item) => item.key));
		for (const item of items) {
			if (item.deviceId !== deviceId) continue;
			const times = keys.has(item.key) ? 0 : (missed.get(item.key) ?? 0) + 1;
			if (times === 0 || pending.complete !== false || times > MISSED_READS) {
				missed.delete(item.key);
			} else {
				missed.set(item.key, times);
				next.push(item);
			}
		}
	}
	// Stable order: a read must not reshuffle the cards someone is reading.
	next.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	codeAsks.items = next.filter((item) => !answered.has(item.key));
	codeAsks.loaded = true;
	void refreshRootModes(
		deviceId,
		next.filter((item) => item.deviceId === deviceId),
		seq
	);
	syncTails();
}

/**
 * The first-turn chip needs each asking subagent's ROOT mode, which the pending items
 * don't carry: one snapshot read per distinct root, redone at every read of its computer.
 */
async function refreshRootModes(deviceId: string, list: CodeAsk[], seq: number) {
	modesSeq.set(deviceId, seq);
	const began = epoch;
	const roots = new Set<string>();
	for (const item of list) {
		if (item.kind !== "permission" || !item.rootId || item.rootId === item.sessionId) continue;
		roots.add(item.rootId);
	}
	const settled = await Promise.allSettled(
		[...roots].map(async (rootId) => {
			const abort = new AbortController();
			aborts.add(abort);
			const timer = setTimeout(() => abort.abort(), READ_MS);
			try {
				const detail = await getAgent(deviceId, rootId, { signal: abort.signal });
				return { key: `${deviceId}:${rootId}`, mode: detail.agent?.permissionMode ?? null };
			} finally {
				clearTimeout(timer);
				aborts.delete(abort);
			}
		})
	);
	if (began !== epoch || modesSeq.get(deviceId) !== seq) return;
	const modes = Object.fromEntries(
		Object.entries(untrack(() => codeAsks.rootModes)).filter(
			([key]) => !key.startsWith(`${deviceId}:`)
		)
	);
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

/** An ask answered here: its computer is read again at once. The read starts first, so that
 * the dismissal also covers what it may still list. */
function settle({ key, deviceId }: CodeAsk) {
	refreshDevice(deviceId);
	dismissCodeAsk(key);
}

/**
 * Tail a waiting session's own stream, for a few of them while the tab is shown: a
 * replied/resolved frame for a listed ask dismisses it the moment it is answered anywhere, and a
 * `reset` (the computer's process restarted) re-reads rather than trusting stale ids.
 * Not while the event stream is healthy, which says the same and costs one connection for all.
 */
function syncTails() {
	const wanted = new Map<string, CodeAsk>();
	const none = document.hidden || untrack(() => eventFeed.healthy);
	for (const item of none ? [] : untrack(() => codeAsks.items)) {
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
				refreshDevice(deviceId);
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
					refreshDevice(deviceId);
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
		offFeed = subscribeFeed(onFeed);
		stopAll = $effect.root(() => {
			// Read as soon as there is a computer to ask, and each that joins them later
			// (the device list may land after the first subscriber).
			const eligible = $derived(
				eligibleDevices()
					.map((d) => d.id)
					.join(",")
			);
			let known = new Set<string>();
			$effect(() => {
				const ids = eligible ? eligible.split(",") : [];
				untrack(() => {
					prune(ids.map((id) => ({ id })));
					for (const id of ids) if (!known.has(id)) refreshDevice(id);
					known = new Set(ids);
					syncTails();
				});
			});
			// The tails give way to the event stream, and come back without it.
			$effect(() => {
				void eventFeed.healthy;
				untrack(syncTails);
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
		offFeed?.();
		offFeed = null;
		epoch += 1;
		for (const abort of aborts) abort.abort();
		aborts.clear();
		readers.clear();
		coveredAt.clear();
		modesSeq.clear();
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
function rereadIfChanged(err: unknown, deviceId: string): void {
	if (err instanceof CodeApiError && err.code === "approval_changed") refreshDevice(deviceId);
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
		settle(item);
		return { ok: true };
	} catch (err) {
		const outcome = replyOutcome(err, m["code.inbox.could_not_answer"]());
		if (outcome.ok) dismissCodeAsk(item.key);
		else rereadIfChanged(err, item.deviceId);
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
		settle(item);
		return { ok: true };
	} catch (err) {
		rereadIfChanged(err, item.deviceId);
		return {
			ok: false,
			error: err instanceof Error ? err.message : m["code.inbox.could_not_answer_question"](),
		};
	}
}
