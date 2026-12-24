import { browser } from "$app/env";
import { clearFileTabs } from "#lib/stores/codeFileTabs.ts";
import type { CodeAgentSession, CodeWorkspace } from "#lib/types/CodeAgent.ts";
import { listAgents, listWorkspaces } from "#lib/codeApi.ts";
import { reconcileById } from "#lib/utils/reconcileById.ts";
import { clearCodeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { codeEnrollment } from "#lib/stores/codeEnrollment.svelte.ts";
import { onCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { clearSessionChats } from "#lib/stores/codeSessionChats.svelte.ts";
import { visibleInterval } from "#lib/utils/visibleInterval.ts";
import {
	coalesced,
	feedBusy,
	feedCovers,
	subscribeFeed,
	type FeedEvent,
} from "#lib/stores/eventFeed.svelte.ts";

/** One paired device's live subtree, read through the proxy. */
export interface DeviceSubtree {
	workspaces: CodeWorkspace[];
	agents: CodeAgentSession[];
	/** The last read of the daemon behind this pairing failed. Any rows are
	 * the last good ones, kept rather than blanked. */
	off: boolean;
	/** The computer could not list all its sessions: one missing here is not known to be gone. */
	partial?: boolean;
}

/**
 * How long a list read is trusted when the panel is entered again: the poll
 * interval, so a returning visit never shows a status older than one poll
 * would have. The cached rows still draw at once and the re-read folds in
 * place, so a read on most visits does not flash.
 */
export const CODE_CACHE_STALE_MS = 8_000;

/**
 * The machines' workspaces and sessions, kept for the browser session
 * (stale-while-revalidate): the sidebar tree mounts and unmounts as the
 * person moves between chats and `/code`, and its rows used to be component
 * state, so every visit began empty and filled in again. Memory only, per
 * person: signing out, a different account, and a stale sign-in all drop it.
 */
export const codeTreeCache = $state<{
	trees: Record<string, DeviceSubtree>;
	fetchedAt: Record<string, number>;
	owner: string | null;
}>({ trees: {}, fetchedAt: {}, owner: null });

const seqs = new Map<string, number>();
/** Bumped by every clear: a read that began before one must not land. */
let generation = 0;

export function isCodeTreeFresh(deviceId: string, now = Date.now()): boolean {
	const at = codeTreeCache.fetchedAt[deviceId];
	return at !== undefined && now - at < CODE_CACHE_STALE_MS;
}

/**
 * Read one device's subtree and fold it into the cache in place: unchanged
 * rows keep their objects. A failed read keeps the rows it has and flags
 * `off`; with nothing cached it records an empty, `off` tree as before.
 * A read that started before a newer one for the same device is discarded.
 */
export function loadDeviceTree(deviceId: string, opts: { force?: boolean } = {}): Promise<void> {
	// Every caller that asks while a read of this device is already on the wire
	// (the tree, the sidebar's list, each chat card, a focus event) shares it: one
	// request, not one per component. A `force` read (after a mutation, whose
	// effect a read begun earlier may predate) starts its own and supersedes.
	const running = inflight.get(deviceId);
	if (running && !opts.force) return running;
	const run = readDeviceTree(deviceId).finally(() => {
		if (inflight.get(deviceId) === run) inflight.delete(deviceId);
	});
	inflight.set(deviceId, run);
	return run;
}

const inflight = new Map<string, Promise<void>>();
/** When each computer's last read that succeeded began; none once one has failed, so that the
 * next tick reads again. */
const coveredAt = new Map<string, number>();
/** How often a computer's news went unread: a read begun before the last time does not count. */
const unread = new Map<string, number>();

/** Something of this computer may have changed with nobody to read it: the next tick does. */
function uncover(deviceId: string): void {
	coveredAt.delete(deviceId);
	unread.set(deviceId, (unread.get(deviceId) ?? 0) + 1);
}

async function readDeviceTree(deviceId: string): Promise<void> {
	const startedAt = Date.now();
	const seq = (seqs.get(deviceId) ?? 0) + 1;
	seqs.set(deviceId, seq);
	const gen = generation;
	const unreadBefore = unread.get(deviceId);
	let fresh: { workspaces: CodeWorkspace[]; agents: CodeAgentSession[]; partial: boolean } | null =
		null;
	try {
		const [{ workspaces }, { agents, complete }] = await Promise.all([
			listWorkspaces(deviceId),
			listAgents(deviceId),
		]);
		fresh = { workspaces, agents, partial: complete === false };
	} catch {
		fresh = null;
	}
	if (gen !== generation || seqs.get(deviceId) !== seq) return;
	const prev = codeTreeCache.trees[deviceId];
	// With no poll there is no listener either: nothing would take the read back.
	if (fresh && stopTreePoll && unread.get(deviceId) === unreadBefore) {
		coveredAt.set(deviceId, startedAt);
	} else coveredAt.delete(deviceId);
	if (!fresh) {
		if (!prev) codeTreeCache.trees[deviceId] = { workspaces: [], agents: [], off: true };
		else if (!prev.off) prev.off = true;
		return;
	}
	codeTreeCache.fetchedAt[deviceId] = Date.now();
	if (!prev) {
		codeTreeCache.trees[deviceId] = { ...fresh, off: false };
		return;
	}
	const workspaces = reconcileById(prev.workspaces, fresh.workspaces);
	const agents = reconcileById(
		prev.agents,
		fresh.partial ? withUnlisted(prev.agents, fresh) : fresh.agents
	);
	if (workspaces !== prev.workspaces) prev.workspaces = workspaces;
	if (agents !== prev.agents) prev.agents = agents;
	if (prev.off) prev.off = false;
	if (!!prev.partial !== fresh.partial) prev.partial = fresh.partial;
}

/** A partial listing does not say a session is gone: keep the rows it left out,
 * except those of a workspace that is itself no longer there. */
function withUnlisted(
	prev: CodeAgentSession[],
	fresh: { workspaces: CodeWorkspace[]; agents: CodeAgentSession[] }
): CodeAgentSession[] {
	const listed = new Set(fresh.agents.map((a) => a.id));
	const workspaces = new Set(fresh.workspaces.map((w) => w.id));
	return [
		...fresh.agents,
		...prev.filter((a) => !listed.has(a.id) && workspaces.has(a.workspaceId)),
	];
}

/** One interval for every mounted consumer (the sidebar, each
 * chat's agent cards): it asks each device that any of them still wants once
 * per tick, however many are mounted, stops with the last one, and — being a
 * `visibleInterval` — asks nothing while the tab is hidden. While the event
 * stream is healthy a whole, answering device with nothing under way is read when
 * the stream says so, and by the poll only about once a minute. One at work keeps
 * the full rate: the stream says nothing of its sub-agents, titles or modes. */
export const TREE_POLL_MS = CODE_CACHE_STALE_MS;
const pollWanted = new Set<() => Iterable<string>>();
let stopTreePoll: (() => void) | null = null;

function wantedIds(): Set<string> {
	const ids = new Set<string>();
	for (const get of pollWanted) for (const id of get()) ids.add(id);
	return ids;
}

/** The least time between the reads events ask of one computer: an agent at work sends many. */
const EVENT_GAP_MS = 2500;

/** A read for an event: one begun before it may not show what it announced. */
const rereads = new Map<string, ReturnType<typeof coalesced>>();
function rereadTree(deviceId: string): void {
	let reread = rereads.get(deviceId);
	if (!reread) {
		reread = coalesced(async () => {
			await inflight.get(deviceId);
			// No longer wanted since the event came.
			if (!wantedIds().has(deviceId)) return uncover(deviceId);
			await loadDeviceTree(deviceId);
			// What comes during the pause is read once, after it.
			await new Promise((resolve) => setTimeout(resolve, EVENT_GAP_MS));
		});
		rereads.set(deviceId, reread);
	}
	void reread.run();
}

function onFeed(event: FeedEvent) {
	if (event.kind === "resync") {
		const wanted = wantedIds();
		for (const id of wanted) rereadTree(id);
		for (const id of [...coveredAt.keys(), ...inflight.keys()]) {
			if (!wanted.has(id)) uncover(id);
		}
	} else if (event.kind === "agent" || event.kind === "computer") {
		if (wantedIds().has(event.computerId)) rereadTree(event.computerId);
		else uncover(event.computerId);
	}
}

export function useCodeTreePoll(wanted: () => Iterable<string>): () => void {
	// A fresh entry per subscription, so two consumers with the same getter are two refs.
	const entry = () => wanted();
	pollWanted.add(entry);
	if (!stopTreePoll) {
		const offFeed = subscribeFeed(onFeed);
		const stopPoll = visibleInterval(() => {
			for (const id of wantedIds()) {
				const tree = codeTreeCache.trees[id];
				const whole = tree && !tree.off && !tree.partial;
				if (whole && feedCovers(coveredAt.get(id) ?? 0) && !feedBusy(id)) continue;
				void loadDeviceTree(id);
			}
		}, TREE_POLL_MS);
		stopTreePoll = () => {
			offFeed();
			stopPoll();
			rereads.clear();
			for (const id of [...coveredAt.keys(), ...inflight.keys()]) uncover(id);
		};
	}
	return () => {
		pollWanted.delete(entry);
		if (pollWanted.size === 0 && stopTreePoll) {
			stopTreePoll();
			stopTreePoll = null;
		}
	};
}

/** A session was archived or deleted here and the daemon said yes: its row
 * goes now; the re-read that follows confirms it. */
export function dropCachedAgent(deviceId: string, agentId: string): void {
	const tree = codeTreeCache.trees[deviceId];
	if (tree) tree.agents = tree.agents.filter((a) => a.id !== agentId);
}

/** A machine was removed. */
export function dropCachedTree(deviceId: string): void {
	// Only this computer's read under way is void.
	seqs.set(deviceId, (seqs.get(deviceId) ?? 0) + 1);
	inflight.delete(deviceId);
	coveredAt.delete(deviceId);
	delete codeTreeCache.trees[deviceId];
	delete codeTreeCache.fetchedAt[deviceId];
}

function clearTrees(): void {
	generation += 1;
	coveredAt.clear();
	codeTreeCache.trees = {};
	codeTreeCache.fetchedAt = {};
}

/** Sign-out: forget every machine, workspace and session this tab learned. */
export function clearCodePanelCache(): void {
	clearTrees();
	clearFileTabs();
	clearSessionChats();
	clearCodeDeviceList();
	for (const id of Object.keys(codeEnrollment)) delete codeEnrollment[id];
	codeTreeCache.owner = null;
}

/** Tell the cache whose it is. A different person than the one it was filled
 * for empties it before anything can draw from it. */
export function bindCodeCacheOwner(userId: string | null | undefined): void {
	// Never on the server: this module is shared by every request there.
	if (!browser || !userId) return;
	if (codeTreeCache.owner && codeTreeCache.owner !== userId) clearCodePanelCache();
	codeTreeCache.owner = userId;
}

// A stale sign-in drops the subtrees with the device list.
onCodeReauth(clearTrees);
