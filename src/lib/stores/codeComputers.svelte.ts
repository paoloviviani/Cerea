/**
 * The computers, as the whole sidebar reads them: the Computers branch, the marks on chat rows
 * and the standalone session rows. The sidebar is mounted twice (the desktop rail and the phone
 * drawer), so this is one ref-counted owner of the loading, built on the shared pollers: one
 * device list, one tree poll, nothing while the tab is hidden, nothing for offline or unpaired
 * computers. It runs for every page where agents are on, whether the branch is open or not.
 */
import { untrack } from "svelte";
import { browser } from "$app/env";
import { writeComputersOpen, readComputersOpen } from "#lib/utils/computersOpen.ts";
import {
	codeDeviceList,
	refreshCodeDevices,
	useCodeDevicePoll,
	type CodeDeviceView,
} from "#lib/stores/codeDeviceList.svelte.ts";
import {
	codeTreeCache,
	isCodeTreeFresh,
	loadDeviceTree,
	useCodeTreePoll,
} from "#lib/stores/codeTreeCache.svelte.ts";
import { codeNeedsYou } from "#lib/stores/codeNeedsYou.svelte.ts";
import {
	noteComputers,
	refreshSessionChats,
	sessionChats,
	sessionsOfChat,
} from "#lib/stores/codeSessionChats.svelte.ts";
import { pendingSessions } from "#lib/utils/agentsStart.ts";
import {
	chatOfChain,
	sessionMark,
	spawnChain,
	strongestMark,
	topLevelSessions,
	type SessionMark,
} from "#lib/utils/sessionMark.ts";
import type { SidebarMachine } from "#lib/utils/sidebarList.ts";

export const computersBranch = $state({ open: false, restored: false });

/** Once per page load, in the browser. */
export function restoreComputersOpen(): void {
	if (computersBranch.restored) return;
	computersBranch.restored = true;
	computersBranch.open = readComputersOpen(globalThis.localStorage);
}

export function setComputersOpen(open: boolean): void {
	computersBranch.restored = true;
	computersBranch.open = open;
	writeComputersOpen(globalThis.localStorage, open);
}

/** The creates the branch has been opened for already. */
const revealed = new Set<string>();

/**
 * Open the branch to show cloud creates in progress (`keys`): once for each, so closing it stays
 * closed, and never remembered, since the user did not choose it.
 */
export function revealComputers(keys: string[]): void {
	if (keys.every((key) => revealed.has(key))) return;
	for (const key of keys) revealed.add(key);
	restoreComputersOpen();
	computersBranch.open = true;
}

/** A computer that is paired and has not been shut out. */
const paired = (device: CodeDeviceView) =>
	device.status === "paired" && device.reenroll !== "revoked";

export function pairedComputers(): CodeDeviceView[] {
	return codeDeviceList.devices.filter(paired);
}

const loadable = () => pairedComputers().filter((device) => device.online !== false);

/** The paired computers whose sessions are known, offline ones with their last. */
export function sidebarMachines(): SidebarMachine[] {
	return pairedComputers().flatMap((device) => {
		const tree = codeTreeCache.trees[device.id];
		if (!tree) return [];
		return [
			{
				id: device.id,
				name: device.name,
				online: device.online !== false && !tree.off,
				cloud: !!device.cloudEnvironmentId,
				agents: tree.agents,
				workspaces: tree.workspaces,
			},
		];
	});
}

/** The mark of one session, from the device list, its tree and the pending asks. */
export function markOfSession(
	deviceId: string,
	sessionId: string,
	pending: Set<string> = pendingSessions(codeNeedsYou.pending)
): SessionMark | null {
	const device = codeDeviceList.devices.find((d) => d.id === deviceId);
	if (!device || !paired(device)) return null;
	const tree = codeTreeCache.trees[deviceId];
	const agents = tree?.agents ?? [];
	return sessionMark({
		deviceId,
		sessionId,
		online: device.online !== false && !tree?.off,
		session: agents.find((a) => a.id === sessionId),
		agents,
		pending,
	});
}

/**
 * Each chat's sessions that are not linked themselves but came from one that is (`spawnChain`).
 * One walk for all the chat rows.
 */
const spawnedByChat = $derived.by(() => {
	const chats: Record<string, string[]> = {};
	for (const [deviceId, tree] of Object.entries(codeTreeCache.trees)) {
		for (const session of topLevelSessions(tree.agents)) {
			if (!session.spawnedBy) continue;
			const chain = spawnChain(deviceId, session.id, tree.agents);
			const [own] = chain;
			if (own in sessionChats.links) continue;
			const chat = chatOfChain(chain, (key) => sessionChats.links[key]);
			if (chat) (chats[chat] ??= []).push(own);
		}
	}
	return chats;
});

/** The mark a chat's row carries for the sessions it started, and those they spawned. */
export function markOfChat(conversationId: string): SessionMark | null {
	const keys = [...sessionsOfChat(conversationId), ...(spawnedByChat[conversationId] ?? [])];
	if (keys.length === 0) return null;
	const pending = pendingSessions(codeNeedsYou.pending);
	return strongestMark(
		keys.map((key) => {
			const at = key.indexOf(":");
			return markOfSession(key.slice(0, at), key.slice(at + 1), pending);
		})
	);
}

let users = 0;
let stopAll: (() => void) | null = null;
/** Whether a chat's answer is being written now. */
let generating: () => boolean = () => false;

function start(): () => void {
	return $effect.root(() => {
		const stopDevicePoll = useCodeDevicePoll();
		const stopTreePoll = useCodeTreePoll(() => loadable().map((d) => d.id));
		// A computer's sessions are read the moment it appears, not at the next tick.
		$effect(() => {
			for (const device of loadable()) {
				if (!(device.id in codeTreeCache.trees)) {
					untrack(() => void loadDeviceTree(device.id));
				}
			}
		});
		$effect(() => {
			const computers = Object.entries(codeTreeCache.trees).map(([deviceId, tree]) => ({
				deviceId,
				online:
					!tree.off && codeDeviceList.devices.find((d) => d.id === deviceId)?.online !== false,
				readAt: codeTreeCache.fetchedAt[deviceId],
				sessions: topLevelSessions(tree.agents),
			}));
			untrack(() => noteComputers(computers, generating()));
		});
		const readAll = (ifStale: boolean) => {
			for (const device of untrack(loadable)) {
				if (!(ifStale && isCodeTreeFresh(device.id))) void loadDeviceTree(device.id);
			}
		};
		untrack(() => readAll(true));
		const onFocus = () => {
			void refreshCodeDevices();
			readAll(false);
			void refreshSessionChats();
		};
		window.addEventListener("focus", onFocus);
		return () => {
			window.removeEventListener("focus", onFocus);
			stopTreePoll();
			stopDevicePoll();
		};
	});
}

/** Subscribe for a component's lifetime, once the sign-in is known to be fresh. */
export function useComputers(chatGenerating?: () => boolean): () => void {
	if (!browser) return () => undefined;
	if (chatGenerating) generating = chatGenerating;
	users += 1;
	if (users === 1) stopAll = start();
	let released = false;
	return () => {
		if (released) return;
		released = true;
		users -= 1;
		if (users > 0) return;
		stopAll?.();
		stopAll = null;
	};
}
