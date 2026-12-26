import { CodeApiError, listDevices, loadCodeStatus, type CodeDeviceView } from "#lib/codeApi.ts";
import { reconcileById } from "#lib/utils/reconcileById.ts";
import { onAppResume } from "#lib/utils/appResume.ts";
import { visibleInterval } from "#lib/utils/visibleInterval.ts";
import { codeReauth, onCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import {
	coalesced,
	eventFeed,
	feedCovers,
	subscribeFeed,
	type FeedEvent,
} from "#lib/stores/eventFeed.svelte.ts";

/**
 * The one shared poll of paired machines. `CodeNavTree` (the tree, every
 * mutation) and `CodePanel` (the empty-state / pending-approval branches)
 * are siblings that both need this list; before this store existed each
 * polled it separately every 8s (X4) — one interval, ref-counted across
 * however many consumers are mounted, replaces both. While the event stream is
 * healthy it says when the list changed, and the poll asks about once a minute.
 */
export const codeDeviceList = $state<{
	devices: CodeDeviceView[];
	/** The computers used only for connectors, from the same read (the Computers page lists them). */
	connectorsOnly: CodeDeviceView[];
	loading: boolean;
	/** When the list was last read successfully; 0 before the first read. */
	fetchedAt: number;
}>({
	devices: [],
	connectorsOnly: [],
	loading: true,
	fetchedAt: 0,
});

const POLL_MS = 8000;
/** With an empty machine list, only every this-many ticks asks (about 32 s). */
const EMPTY_POLL_EVERY = 4;
/** The list is kept across visits (stale-while-revalidate); entering the
 * panel re-reads it only once it is older than this. */
export const CODE_LIST_STALE_MS = POLL_MS;

/** What the event stream may be trusted to have kept current: the last read that succeeded, or 0
 * once one has failed or been thrown away, so that the next tick reads again. */
let coveredAt = 0;
/** How often the last consumer has left: a read begun before the last time does not count. */
let unheard = 0;

let stopPoll: (() => void) | null = null;
let refCount = 0;
/** Consumers that wait for a machine to appear (the pairing dialog, the Agents panel) keep the full rate. */
let fastRefs = 0;
let stopResume: (() => void) | null = null;

// A stale sign-in drops what the machines told us: the list, and with it every
// name and count the tree and the inbox would draw. The poll also stops asking.
onCodeReauth(() => {
	codeDeviceList.devices = [];
	codeDeviceList.connectorsOnly = [];
	listEpoch += 1;
	codeDeviceList.loading = false;
	codeDeviceList.fetchedAt = 0;
	coveredAt = 0;
});

/** Sign-out or another account: forget the list, and show the loading state
 * again until the next account's own read lands. */
export function clearCodeDeviceList(): void {
	listEpoch += 1;
	codeDeviceList.devices = [];
	codeDeviceList.connectorsOnly = [];
	// With the sign-in stale nothing will read the list again, so "loading"
	// would never end.
	codeDeviceList.loading = !codeReauth.required;
	codeDeviceList.fetchedAt = 0;
	coveredAt = 0;
}

// Bumped by every local mutation (and every new read): a list read that
// started before it is stale and must not overwrite what the mutation
// already showed, or a revoked machine's card would reappear until the next
// poll tick.
let listEpoch = 0;

/**
 * Whether a device belongs in the Agents panel. A connectors machine (`machine.mode`, ADR 0102)
 * runs no coding agent: it is managed under the workspace's Local connectors tab, and the nav
 * tree, the empty state, the handoff and schedule target pickers must never offer it. The server
 * leaves such machines out of this list already; this is the same rule at the one place every
 * consumer reads, so a machine that slips through (an older server) still never shows.
 */
export function isAgentDevice(device: CodeDeviceView): boolean {
	return device.machine?.mode !== "connectors";
}

/** A machine was revoked/removed: drop it from the shared list now, without
 * waiting on a round trip, and discard any list read still in flight. */
export function dropCodeDevice(id: string): void {
	listEpoch += 1;
	coveredAt = 0;
	codeDeviceList.loading = false;
	codeDeviceList.devices = codeDeviceList.devices.filter((d) => d.id !== id);
	codeDeviceList.connectorsOnly = codeDeviceList.connectorsOnly.filter((d) => d.id !== id);
}

/** Re-read the list and fold it in place (unchanged machines keep their
 * rows). `ifStale` skips the read while the cached list is still young: the
 * visit's first read, which must not flash or refetch on every return. A
 * failed read keeps the cached list. */
export async function refreshCodeDevices(opts: { ifStale?: boolean } = {}): Promise<void> {
	if (codeReauth.required) return;
	if (opts.ifStale && Date.now() - codeDeviceList.fetchedAt < CODE_LIST_STALE_MS) return;
	const epoch = ++listEpoch;
	const unheardBefore = unheard;
	try {
		const { devices, connectorsOnly = [] } = await listDevices();
		if (epoch === listEpoch) {
			const next = reconcileById(codeDeviceList.devices, devices.filter(isAgentDevice));
			if (next !== codeDeviceList.devices) codeDeviceList.devices = next;
			const others = reconcileById(codeDeviceList.connectorsOnly, connectorsOnly);
			if (others !== codeDeviceList.connectorsOnly) codeDeviceList.connectorsOnly = others;
			codeDeviceList.fetchedAt = Date.now();
			// With nobody subscribed there is no listener to take it back.
			coveredAt = refCount > 0 && unheard === unheardBefore ? codeDeviceList.fetchedAt : 0;
		}
	} catch (err) {
		if (epoch === listEpoch) coveredAt = 0;
		// A 401 that is not the stale-sign-in answer means there is no session
		// at all (it lapsed while the tab was open): the list cannot come back
		// by polling. Ask `/status`, which flags it and sends the person to
		// sign in again, rather than keeping a list of machines frozen as it
		// was. Any other failure is transient: keep the last good list rather
		// than blanking the tree; the next poll tick tries again.
		if (err instanceof CodeApiError && err.status === 401) void loadCodeStatus(true);
	} finally {
		if (epoch === listEpoch) codeDeviceList.loading = false;
	}
}

const reread = coalesced(() => refreshCodeDevices());
let offFeed: (() => void) | null = null;

function onFeed(event: FeedEvent) {
	if (event.kind === "resync" || event.kind === "computer") void reread.run();
}

/** Call from `onMount`; call the returned function from its cleanup. The
 * interval runs while at least one consumer is mounted, and stops with the
 * last one — never zero, never more than one. `fast` keeps the full rate
 * while the list is empty (someone is waiting for a machine to show up). */
export function useCodeDevicePoll(opts: { fast?: boolean } = {}): () => void {
	refCount += 1;
	if (opts.fast) fastRefs += 1;
	if (refCount === 1) {
		void refreshCodeDevices({ ifStale: true });
		offFeed = subscribeFeed(onFeed);
		// A hidden tab asks nothing (`visibleInterval` stops, and re-reads on
		// return). With no machine paired nothing can change on its own (pairing
		// and removing both re-read at once), so that case asks every fourth tick.
		let emptyTicks = 0;
		stopPoll = visibleInterval(() => {
			// What the list says beyond the stream's news (last seen, credentials) waits.
			if (feedCovers(coveredAt)) return;
			// A read owed to the stream is not put off.
			const owed = eventFeed.healthy && coveredAt === 0;
			const empty = codeDeviceList.devices.length === 0;
			if (empty && !owed && !codeReauth.required && fastRefs === 0) {
				emptyTicks += 1;
				if (emptyTicks % EMPTY_POLL_EVERY !== 0) return;
			} else {
				emptyTicks = 0;
			}
			void refreshCodeDevices();
		}, POLL_MS);
		// A sleeping tab's interval is throttled or frozen: re-read the moment
		// the app is back, and let a returning sign-in clear the stale flag.
		stopResume = onAppResume(() => {
			if (codeReauth.required) void loadCodeStatus(true);
			void refreshCodeDevices();
		});
	}
	return () => {
		if (opts.fast) fastRefs = Math.max(0, fastRefs - 1);
		refCount = Math.max(0, refCount - 1);
		if (refCount === 0 && stopPoll) {
			stopPoll();
			stopPoll = null;
			stopResume?.();
			stopResume = null;
			offFeed?.();
			offFeed = null;
			// What changes until someone subscribes again is heard by nobody.
			coveredAt = 0;
			unheard += 1;
		}
	};
}

export type { CodeDeviceView };
