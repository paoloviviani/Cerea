<!--
	The sidebar's agents panel: paired devices, each with its workspaces and
	their sessions, plus every action the person needs — pair, add a
	workspace, start an agent, revoke, archive a session, rename or archive
	a workspace. Nothing here talks to the daemon: rows are Cerea's pairing
	records and proxy calls (`codeApi`), and an agent row is only ever an
	address (`/code?device=&ws=&agent=`).

	All mutations live here, not in the agent pane: one owner for the
	device list means a pair, a revoke or a creation updates the tree the
	person is looking at, wherever they opened the dialog from.

	The two removals confirm first, then ask the daemon and redraw the
	acted-on device's subtree from its answer — never an optimistic splice,
	because the daemon owns the listings an archived row disappears from.
	When the row that went is the one open in the address, the person is
	navigated away: an archived session or workspace is not one the panel
	can still show. A creation navigates the other way: the workspace or
	session just made is the one the person is dropped on, so the panel
	lands where the action put them.
-->
<script lang="ts">
	import { agentDisplayTitle } from "#lib/utils/codeAgentTitle.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonRows from "#lib/components/skeleton/SkeletonRows.svelte";
	import { m } from "#lib/paraglide/messages.js";
	import { onMount, untrack } from "svelte";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import { goto } from "$app/navigation";
	import { DropdownMenu } from "bits-ui";
	import RowMenu, { MENU_ITEM, MENU_ITEM_DANGER } from "./RowMenu.svelte";
	import { longPress } from "#lib/utils/longPress.ts";
	import { formatCompactAge } from "#lib/utils/relativeTime.ts";
	import LucidePlus from "~icons/lucide/plus";
	import LucideLaptop from "~icons/lucide/laptop";
	import LucideFolder from "~icons/lucide/folder";
	import LucideGitBranch from "~icons/lucide/git-branch";
	import LucideGitFork from "~icons/lucide/git-fork";
	import LucideRefreshCw from "~icons/lucide/refresh-cw";
	import LucideUnplug from "~icons/lucide/unplug";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import LucidePencil from "~icons/lucide/pencil";
	import LucideUsers from "~icons/lucide/users";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideCheck from "~icons/lucide/check";
	import LucideCircleHelp from "~icons/lucide/circle-help";
	import LucideX from "~icons/lucide/x";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import LucideClock from "~icons/lucide/clock";
	import LucideShield from "~icons/lucide/shield";
	import {
		bindCodeCacheOwner,
		codeTreeCache,
		dropCachedAgent,
		dropCachedTree,
		isCodeTreeFresh,
		loadDeviceTree,
		useCodeTreePoll,
		type DeviceSubtree,
	} from "#lib/stores/codeTreeCache.svelte.ts";
	import { forgetTranscript, transcriptKey } from "#lib/stores/agentTranscriptCache.ts";
	import {
		confirmDevice,
		revokeDevice,
		setAgentUse,
		setNeverReview,
		archiveAgent,
		deleteAgent,
		archiveWorkspace,
		type CodeDeviceView,
	} from "#lib/codeApi.ts";
	import {
		isScheduledTitle,
		type CodeAgentSession,
		type CodeWorkspace,
	} from "#lib/types/CodeAgent.ts";
	import {
		codeDeviceList,
		refreshCodeDevices,
		dropCodeDevice,
		useCodeDevicePoll,
	} from "#lib/stores/codeDeviceList.svelte.ts";
	import CopyToClipBoardBtn from "#lib/components/CopyToClipBoardBtn.svelte";
	import { usePublicConfig } from "#lib/utils/PublicConfig.svelte.ts";
	import { buildEnrollCommand } from "#lib/codeEnrollCommand.ts";
	import DeviceUpgrade from "./DeviceUpgrade.svelte";
	import DeviceRunMode from "./DeviceRunMode.svelte";
	import DeviceRunModeDialog from "./DeviceRunModeDialog.svelte";
	import { displayRunMode } from "#lib/galopinRunMode.ts";
	import LucideInfo from "~icons/lucide/info";
	import PairDeviceDialog from "./PairDeviceDialog.svelte";
	import CloudCreateButton from "./CloudCreateButton.svelte";
	import CloudNotices from "./CloudNotices.svelte";
	import CloudEnvironmentCard from "./CloudEnvironmentCard.svelte";
	import CloudEnvironmentUpdate from "./CloudEnvironmentUpdate.svelte";
	import CloudEnvironmentStatus from "./CloudEnvironmentStatus.svelte";
	import CloudEnvironmentPanels from "./CloudEnvironmentPanels.svelte";
	import {
		cloud,
		cloudFor,
		startCloud,
		stopCloud,
		useCloudPoll,
	} from "#lib/stores/cloudEnvironments.svelte.ts";
	import LucidePlay from "~icons/lucide/play";
	import LucideSquare from "~icons/lucide/square";
	import PermissionsDialog from "./PermissionsDialog.svelte";
	import { stepOf } from "#lib/types/machineProtocolConstants.ts";
	import MachineProfilesDialog from "./MachineProfilesDialog.svelte";
	import { error as errorToast } from "#lib/stores/errors.ts";
	import WorkspaceDialog from "./WorkspaceDialog.svelte";
	import WorkspaceRenameDialog from "./WorkspaceRenameDialog.svelte";
	import WorktreeDialog from "./WorktreeDialog.svelte";
	import AgentRenameDialog from "./AgentRenameDialog.svelte";
	import AgentDialog from "./AgentDialog.svelte";
	import CodeConfirmDialog from "./CodeConfirmDialog.svelte";
	import SessionMark from "../nav/SessionMark.svelte";
	import { sessionMark } from "#lib/utils/sessionMark.ts";
	import { pendingSessions } from "#lib/utils/agentsStart.ts";
	import { codeNeedsYou } from "#lib/stores/codeNeedsYou.svelte.ts";
	import {
		SHOW_SUBAGENTS_KEY,
		parentRow,
		nestSessions,
		readShowSubagents,
		subagentRow,
		spawnedRow,
		visibleAgents,
		workspaceLabel,
	} from "#lib/utils/codeSubagents.ts";
	import {
		pruneTreeCollapse,
		readTreeCollapse,
		writeTreeCollapse,
		workspaceKey,
	} from "#lib/utils/codeTreeCollapse.ts";

	/** Under the sidebar's Computers branch: no heading of its own (the branch is it), and Pair
	 * sits at the end of the list (at the top while there is no computer to list). */
	let { inSidebar = false }: { inSidebar?: boolean } = $props();

	// The subtrees live in a module cache, not here: this component mounts and
	// unmounts as the person moves between chats and /code, and rows held in
	// component state began empty on every visit.
	bindCodeCacheOwner(page.data.user?.id);
	$effect(() => bindCodeCacheOwner(page.data.user?.id));
	const trees = $derived(codeTreeCache.trees);
	const sk = delayedLoading(() => codeDeviceList.loading);
	const noDevices = $derived(!codeDeviceList.loading && codeDeviceList.devices.length === 0);
	let pairingOpen = $state(false);
	let workspaceDialogFor = $state<string | null>(null);
	let agentDialogFor = $state<{ device: CodeDeviceView; workspace: CodeWorkspace } | null>(null);
	/** The workspace whose rename dialog is open, with its device. */
	let renameFor = $state<{ device: CodeDeviceView; workspace: CodeWorkspace } | null>(null);
	/** The repo workspace a "New worktree…" dialog is open for, with its device. */
	let worktreeFor = $state<{ device: CodeDeviceView; workspace: CodeWorkspace } | null>(null);
	/** The machine whose delegate-profiles dialog is open. */
	let profilesFor = $state<CodeDeviceView | null>(null);
	/** The machine whose "How it runs" dialog is open (the old run-mode disclosure). */
	let runModeFor = $state<CodeDeviceView | null>(null);
	/** The agent whose rename dialog is open, with its device. */
	let renameAgentFor = $state<{ device: CodeDeviceView; agent: CodeAgentSession } | null>(null);
	/** The session whose Permissions dialog is open, with its device. The
	 * dialog reads that session's rules itself, so any row's menu can open
	 * it — the selection does not matter. */
	let permissionsFor = $state<{ device: CodeDeviceView; agent: CodeAgentSession } | null>(null);
	/** A removal waiting for its confirmation: which row, on which device. */
	let confirmRequest = $state<
		| { kind: "agent"; device: CodeDeviceView; agent: CodeAgentSession }
		| { kind: "agent-delete"; device: CodeDeviceView; agent: CodeAgentSession }
		| { kind: "workspace"; device: CodeDeviceView; workspace: CodeWorkspace }
		| { kind: "device"; device: CodeDeviceView }
		| { kind: "agents-off"; device: CodeDeviceView }
		| null
	>(null);

	// Only on /code do `device`/`ws`/`agent` name a selection: on the Schedules
	// page they prefill the editor, and the tree must not highlight them.
	const onCodePage = $derived(page.route.id === "/code");
	const selectedDeviceId = $derived(onCodePage ? page.url.searchParams.get("device") : null);
	const selectedWorkspaceId = $derived(onCodePage ? page.url.searchParams.get("ws") : null);
	const selectedAgentId = $derived(onCodePage ? page.url.searchParams.get("agent") : null);

	const pending = $derived(pendingSessions(codeNeedsYou.pending));

	// The same one-liner the pairing dialog prints (§12): a device flagged
	// `reenroll` shows it too, rather than a bare "go re-pair" pointer with
	// nothing to act on.
	const publicConfig = usePublicConfig();
	const reenrollCommand = $derived(
		buildEnrollCommand({
			origin: publicConfig.origin,
			issuer: page.data.codeOidcIssuerUrl ?? "",
			gatewayOrigin: page.data.codeGatewayOrigin || page.url.origin,
			clientId: page.data.codeOidcClientId,
		})
	);

	// Collapsed devices and device+workspace groups (1b), remembered in
	// localStorage across reloads. Only what is actually collapsed is
	// stored — the empty case (nobody has collapsed anything) needs no
	// entry at all, so a fresh browser or a freshly paired device starts
	// expanded. deviceCounts is each device's last-known workspace count,
	// carried in the same record so a collapsed device's badge still reads
	// right after a reload even though lazy loading means it is not
	// re-fetched to refresh it (a workspace's own session-count badge needs
	// no such cache — see `codeTreeCollapse.ts`).
	let collapsedDevices = $state<Set<string>>(new Set());
	let collapsedWorkspaces = $state<Set<string>>(new Set());
	let deviceCounts = $state<Record<string, number>>({});
	onMount(() => {
		const stored = readTreeCollapse(globalThis.localStorage);
		collapsedDevices = new Set(stored.devices);
		collapsedWorkspaces = new Set(stored.workspaces);
		deviceCounts = stored.deviceCounts;
	});
	function persistTreeState() {
		writeTreeCollapse(globalThis.localStorage, {
			devices: [...collapsedDevices],
			workspaces: [...collapsedWorkspaces],
			deviceCounts,
		});
	}
	// A device revoked (here or in another tab) never reappears, so its
	// stale id would otherwise sit in localStorage forever — dropped as
	// soon as the real device list says it is gone.
	$effect(() => {
		const known = new Set(codeDeviceList.devices.map((d) => d.id));
		if (known.size === 0) return;
		const pruned = pruneTreeCollapse(
			{ devices: [...collapsedDevices], workspaces: [...collapsedWorkspaces], deviceCounts },
			known
		);
		if (
			pruned.devices.length !== collapsedDevices.size ||
			pruned.workspaces.length !== collapsedWorkspaces.size ||
			Object.keys(pruned.deviceCounts).length !== Object.keys(deviceCounts).length
		) {
			collapsedDevices = new Set(pruned.devices);
			collapsedWorkspaces = new Set(pruned.workspaces);
			deviceCounts = pruned.deviceCounts;
			persistTreeState();
		}
	});
	// Every time a device's subtree loads (expanded or not — a device just
	// collapsed keeps polling nothing further, but its last answer is still
	// in `trees`), its workspace count is captured for the badge a future
	// reload might need to show before that device is expanded again.
	$effect(() => {
		let changed = false;
		const next = { ...deviceCounts };
		for (const [deviceId, tree] of Object.entries(trees)) {
			if (tree.off) continue;
			if (next[deviceId] !== tree.workspaces.length) {
				next[deviceId] = tree.workspaces.length;
				changed = true;
			}
		}
		if (changed) {
			deviceCounts = next;
			persistTreeState();
		}
	});

	/** Every row honours its stored state, the selected one included — the
	 * chevron on the row someone is looking at has to do something. Navigation
	 * reveals a collapsed row once (below); after that it is theirs to fold. */
	function isDeviceExpanded(deviceId: string): boolean {
		return !collapsedDevices.has(deviceId);
	}
	function isWorkspaceExpanded(deviceId: string, workspaceId: string): boolean {
		return !collapsedWorkspaces.has(workspaceKey(deviceId, workspaceId));
	}
	// A new address reveals the device and workspace it names, once: going
	// somewhere must never land on a folded row, but the first render is not a
	// navigation — a reload keeps what the person had folded, selection or not.
	let lastAddress: string | undefined;
	$effect(() => {
		const address = `${selectedDeviceId}|${selectedWorkspaceId}|${selectedAgentId}`;
		const previous = lastAddress;
		lastAddress = address;
		if (previous === undefined || previous === address) return;
		untrack(() => {
			let changed = false;
			if (selectedDeviceId && collapsedDevices.has(selectedDeviceId)) {
				const next = new Set(collapsedDevices);
				next.delete(selectedDeviceId);
				collapsedDevices = next;
				changed = true;
			}
			if (selectedDeviceId && selectedWorkspaceId) {
				const key = workspaceKey(selectedDeviceId, selectedWorkspaceId);
				if (collapsedWorkspaces.has(key)) {
					const next = new Set(collapsedWorkspaces);
					next.delete(key);
					collapsedWorkspaces = next;
					changed = true;
				}
			}
			if (changed) persistTreeState();
		});
	});
	function toggleDeviceCollapsed(deviceId: string) {
		const next = new Set(collapsedDevices);
		if (next.has(deviceId)) next.delete(deviceId);
		else next.add(deviceId);
		collapsedDevices = next;
		persistTreeState();
	}
	function toggleWorkspaceCollapsed(deviceId: string, workspaceId: string) {
		const key = workspaceKey(deviceId, workspaceId);
		const next = new Set(collapsedWorkspaces);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		collapsedWorkspaces = next;
		persistTreeState();
	}

	function agentsOf(tree: DeviceSubtree | undefined, workspaceId: string): CodeAgentSession[] {
		return visibleAgents(tree?.agents ?? [], showSubagents).filter(
			(agent) => agent.workspaceId === workspaceId
		);
	}

	// Machines that cannot answer sink to the bottom (the order is otherwise
	// the list's own, so a poll never reshuffles the ones in use).
	function isDimmed(device: CodeDeviceView): boolean {
		return device.reenroll === "revoked" || (device.status === "paired" && device.online === false);
	}
	const sortedDevices = $derived(
		[...codeDeviceList.devices].sort((a, b) => Number(isDimmed(a)) - Number(isDimmed(b)))
	);

	/** At most this many nested rows show under a session until it is opened. */
	const CHILDREN_SHOWN = 2;
	/** Parents whose nested rows are all shown (`deviceId:agentId`), in memory only. */
	let expandedChildren = $state<Set<string>>(new Set());
	function toggleChildren(key: string) {
		const next = new Set(expandedChildren);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		expandedChildren = next;
	}

	/** The row whose ⋯ menu is open, by key: one menu at a time, and a touch
	 * long-press on a row opens the same menu the ⋯ button does. */
	let menuOpenKey = $state<string | null>(null);
	const menuOpen = (key: string) => menuOpenKey === key;
	const setMenuOpen = (key: string) => (open: boolean) => {
		if (open) menuOpenKey = key;
		else if (menuOpenKey === key) menuOpenKey = null;
	};
	const openMenu = (key: string) => () => (menuOpenKey = key);

	function ageOf(date: Date | string | undefined | null): string {
		return formatCompactAge(date);
	}

	// Subagents are listed under their own workspace, marked rather than
	// nested (a parent and its subagent can live in different worktrees).
	// The toggle hides them; on by default, remembered per browser.
	let showSubagents = $state(true);
	onMount(() => {
		showSubagents = readShowSubagents(globalThis.localStorage);
	});
	function toggleSubagents() {
		showSubagents = !showSubagents;
		globalThis.localStorage?.setItem(SHOW_SUBAGENTS_KEY, String(showSubagents));
	}
	const hasSubagents = $derived(
		Object.values(trees).some((tree) => tree.agents.some((agent) => agent.parentId))
	);

	function reloadDevice(deviceId: string) {
		// After a mutation: never folded into a read that began before it.
		return loadDeviceTree(deviceId, { force: true });
	}

	// The device list itself is the shared poll (`codeDeviceList.svelte.ts`,
	// X4) — CodePanel reads the same interval instead of running its own.
	// This tree additionally loads each *online, paired, expanded* device's
	// own workspace/agent subtree: never for an offline one (X4 — a device
	// with nothing to answer must never even be asked, which is what used
	// to freeze the tree behind `Promise.all`), never for one still
	// `pending`, which has no subtree to show yet, and never for one
	// collapsed (1b) — its row and online status still show, but its
	// workspaces and agents are not fetched until it is expanded.
	const loadableDevices = $derived(
		codeDeviceList.devices.filter(
			(device) =>
				device.status === "paired" && device.online !== false && isDeviceExpanded(device.id)
		)
	);
	// Each device's subtree is painted in as it answers, not held behind
	// whichever device is slowest (X4): a `Promise.all` that only assigns
	// `trees` once every promise has settled meant one slow machine blocked
	// every other device's rows too, reload after reload.
	// `ifStale` (the visit's first read) skips a device whose cached subtree is
	// still young, so returning to /code neither refetches nor flashes.
	async function refreshTrees(opts: { ifStale?: boolean } = {}) {
		await Promise.all(
			loadableDevices
				.filter((device) => !(opts.ifStale && isCodeTreeFresh(device.id)))
				.map((device) => loadDeviceTree(device.id))
		);
	}
	// The device list (`codeDeviceList`) and this tree's own load are two
	// independent async fetches; nothing else ties them together. Without
	// this, a device that becomes loadable *after* the mount-time
	// `refreshTrees()` already ran (the ordinary case: `refreshCodeDevices()`
	// is still in flight when it runs) sat with no subtree at all until the
	// next `TREE_POLL_MS` tick — up to 8s of "no workspaces or agents yet"
	// after every page refresh, measured on the real-machine harness.
	$effect(() => {
		for (const device of loadableDevices) {
			if (!(device.id in trees)) void reloadDevice(device.id);
		}
	});
	onMount(() => {
		const stopDevicePoll = useCodeDevicePoll();
		const stopCloudPoll = useCloudPoll();
		void refreshTrees({ ifStale: true });
		const stopTreePoll = useCodeTreePoll(() => loadableDevices.map((d) => d.id));
		const onFocus = () => {
			void refreshCodeDevices();
			void refreshTrees();
		};
		window.addEventListener("focus", onFocus);
		return () => {
			stopDevicePoll();
			stopCloudPoll();
			stopTreePoll();
			window.removeEventListener("focus", onFocus);
		};
	});

	let actionFailure = $state<string | null>(null);

	// Cloud environments (ADR 0130). An environment with a machine row is that row (state and actions
	// under it); one without — being made, never paired, failed — is a card above the list.
	const cloudRowIds = $derived(
		new Set(
			codeDeviceList.devices.flatMap((d) => (d.cloudEnvironmentId ? [d.cloudEnvironmentId] : []))
		)
	);
	const cloudCards = $derived(cloud.environments.filter((e) => !cloudRowIds.has(e.id)));
	/** A create still waiting on the server shows its own card until the server's row stands in for it. */
	const pendingCard = $derived(
		cloud.pending.length > 0 && !cloudCards.some((e) => e.state === "starting")
			? cloud.pending[0]
			: null
	);
	/** The cloud environment whose rename or delete form is open under its row. */
	let cloudPanel = $state<{ id: string; kind: "rename" | "delete" } | null>(null);

	async function handleConfirm(id: string) {
		try {
			await confirmDevice(id);
			await refreshCodeDevices();
		} catch (err) {
			actionFailure = err instanceof Error ? err.message : m["code.nav.could_not_confirm"]();
		}
	}

	async function toggleNeverReview(id: string, value: boolean) {
		try {
			await setNeverReview(id, value);
			await refreshCodeDevices();
		} catch (err) {
			errorToast.set(err instanceof Error ? err.message : m["code.auto.device.failed"]());
		}
	}

	/** Only where the computer would still be good for something: its connectors. */
	const canStopAgents = $derived(
		page.data.localConnectorsEnabled === true && !page.data.localConnectorsDenied
	);

	async function handleRevoke({ id, cloudEnvironmentId }: CodeDeviceView) {
		// A failure propagates to the confirm dialog, which stays open with the
		// reason under it (and a retry) rather than closing on a silent banner.
		await revokeDevice(id, cloudEnvironmentId);
		leaveDevice(id);
	}

	async function handleStopAgents(id: string) {
		await setAgentUse(id, false);
		leaveDevice(id);
	}

	/** A computer that is no longer in the Agents panel. */
	function leaveDevice(id: string) {
		// The server said yes: the card goes now. The list is re-read in the
		// background, never awaited: a slow or failing re-read must not hold
		// the dialog busy (or report a revoke that happened as a failure).
		dropCodeDevice(id);
		void refreshCodeDevices();
		dropCachedTree(id);
		if (selectedDeviceId === id) {
			void goto(`${base}/code`, { reset: false });
		}
	}

	/**
	 * Archive one session. The daemon answers first, the person leaves the
	 * archived session's address second, and the tree is re-read last — the
	 * daemon's listings, not a local guess, decide what the tree shows.
	 * Throw on failure: the confirm dialog holds the question open with the
	 * daemon's own words, and nothing here pretends it worked.
	 */
	async function handleArchiveAgent(device: CodeDeviceView, agent: CodeAgentSession) {
		await archiveAgent(device.id, agent.id);
		forgetTranscript(transcriptKey(device.id, agent.id));
		dropCachedAgent(device.id, agent.id);
		if (selectedDeviceId === device.id && selectedAgentId === agent.id) {
			void goto(`${base}/code?device=${device.id}&ws=${agent.workspaceId}`, { reset: false });
		}
		await reloadDevice(device.id);
	}

	/**
	 * Delete one session for good: unlike archive, its attachments go with
	 * it. Same redraw discipline as archive — the daemon answers first, the
	 * person leaves the deleted address second, the tree is re-read last.
	 */
	async function handleDeleteAgent(device: CodeDeviceView, agent: CodeAgentSession) {
		await deleteAgent(device.id, agent.id);
		forgetTranscript(transcriptKey(device.id, agent.id));
		dropCachedAgent(device.id, agent.id);
		if (selectedDeviceId === device.id && selectedAgentId === agent.id) {
			void goto(`${base}/code?device=${device.id}&ws=${agent.workspaceId}`, { reset: false });
		}
		await reloadDevice(device.id);
	}

	/** Whether the open address lives on a workspace that just went — its
	 * own row, or one of the sessions that were archived with it. */
	function addressOnWorkspace(deviceId: string, workspaceId: string): boolean {
		if (selectedDeviceId !== deviceId) return false;
		if (selectedWorkspaceId === workspaceId) return true;
		const agent = trees[deviceId]?.agents.find((a) => a.id === selectedAgentId);
		return agent?.workspaceId === workspaceId;
	}

	async function handleArchiveWorkspace(
		device: CodeDeviceView,
		workspace: CodeWorkspace,
		removeWorktree: boolean
	) {
		await archiveWorkspace(device.id, workspace.id, removeWorktree ? { removeWorktree: true } : {});
		if (addressOnWorkspace(device.id, workspace.id)) {
			void goto(`${base}/code?device=${device.id}`, { reset: false });
		}
		await reloadDevice(device.id);
	}

	function handlePaired(device: CodeDeviceView) {
		pairingOpen = false;
		void refreshCodeDevices();
		void reloadDevice(device.id);
		void goto(`${base}/code?device=${device.id}`, { reset: false });
	}

	function row(active: boolean, holdsSelection = false, device = false): string {
		// flex-1, not flex-none: the row's link fills the row so its
		// trailing actions (the add button, the kebab) pin to the sidebar's
		// right edge. A second flex utility on the call site would lose to
		// stylesheet order regardless of class order, so growth lives here
		// alone — call sites carry no flex sizing of their own.
		// `holdsSelection`: a folded row with the selection hidden inside it —
		// a lighter wash, so it does not read as the selected row itself.
		// `device`: a machine row, a touch taller and always bold — it is the
		// group's heading now that the gutter under it is gone.
		const emphasis = device
			? "h-9 text-sm font-medium max-sm:h-11"
			: `h-9 text-sm max-sm:h-11${holdsSelection ? " font-medium" : ""}`;
		const wash = active
			? "bg-selected font-medium text-ink"
			: holdsSelection
				? "bg-sunken text-ink-muted hover:bg-hover"
				: "text-ink-muted hover:bg-hover";
		return `flex ${emphasis} flex-1 items-center gap-1.5 rounded-lg px-2 text-left ${wash}`;
	}
</script>

{#snippet tools()}
	<div class="flex items-center justify-between px-2 pt-1">
		{#if !inSidebar}
			<span class="text-xs font-semibold text-ink-faint">{m["code.nav.devices"]()}</span>
		{/if}
		<div class="flex flex-wrap items-center justify-end gap-x-0.5">
			<button
				class="flex h-6 items-center gap-1 rounded-lg px-1.5 text-xs text-ink-faint hover:bg-hover"
				title={m["code.nav.pair_title"]()}
				onclick={() => (pairingOpen = true)}
			>
				<LucidePlus class="size-3.5" />
				{m["code.nav.pair"]()}
			</button>
			<CloudCreateButton />
		</div>
	</div>
{/snippet}

<div class="flex flex-col gap-px">
	{#if !inSidebar || noDevices}{@render tools()}{/if}
	<CloudNotices />
	{#each cloudCards as env (env.id)}
		<CloudEnvironmentCard {env} />
	{/each}
	{#if pendingCard}
		<CloudEnvironmentCard env={null} pendingName={pendingCard.name} />
	{/if}

	{#if actionFailure}
		<div class="mx-2 mb-1 rounded-lg bg-danger-subtle p-2 text-xs text-danger">
			<p class="flex items-center gap-1.5 font-medium">
				<LucideTriangleAlert class="size-3.5" />
				{actionFailure}
			</p>
		</div>
	{/if}
	{#if sk.visible}
		<SkeletonBusy label={m["code.nav.loading"]()}>
			<SkeletonRows count={4} leading rowHeight="2rem" />
		</SkeletonBusy>
	{:else if codeDeviceList.loading}
		<!-- inside the delay: nothing yet -->
	{:else if codeDeviceList.devices.length === 0}
		<div class="px-2 py-3 text-sm text-ink-faint">
			<p class="flex items-center gap-1.5">
				<LucideLaptop class="size-4 shrink-0" />
				{m["code.nav.no_devices"]()}
			</p>
			<button
				class="mt-2 flex h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-accent-solid px-2 text-sm font-medium text-white hover:bg-accent-solid-hover"
				onclick={() => (pairingOpen = true)}
			>
				<LucidePlus class="size-4" />
				{m["code.nav.pair_device"]()}
			</button>
			<CloudCreateButton variant="empty" />
		</div>
	{:else}
		{#if hasSubagents}
			<button
				type="button"
				class="mb-1 flex h-6 items-center gap-1.5 px-2 text-xs text-ink-faint hover:text-ink"
				aria-pressed={showSubagents}
				onclick={toggleSubagents}
			>
				<span
					class="flex size-3 items-center justify-center rounded-sm border {showSubagents
						? 'border-accent bg-accent-solid text-white'
						: 'border-line'}"
				>
					{#if showSubagents}<LucideCheck class="size-2.5" />{/if}
				</span>
				{m["code.nav.show_subagents"]()}
			</button>
		{/if}
		{#each sortedDevices as device (device.id)}
			{@const tree = trees[device.id]}
			{@const deviceActive = device.id === selectedDeviceId}
			{@const deviceExpanded = isDeviceExpanded(device.id)}
			{@const isDead = device.reenroll === "revoked"}
			{@const online = device.online !== false}
			{@const cloudEnv = cloudFor(device.cloudEnvironmentId)}
			{@const offline = device.status === "paired" && !isDead && !online && !cloudEnv}
			{@const expired = device.credentialState === "expired"}
			{@const deviceMenu = `d:${device.id}`}
			<!-- A cloud environment's dot is its own state (the machine link can outlive a stopped
			     container for a moment, and says nothing of one that is coming up): ready green,
			     starting amber and pulsing, stopped grey, failed red. -->
			{@const dotState = cloudEnv
				? cloudEnv.state === "ready"
					? "online"
					: cloudEnv.state === "starting"
						? "starting"
						: cloudEnv.state === "failed"
							? "failed"
							: "offline"
				: expired
					? "expired"
					: online
						? "online"
						: "offline"}
			{@const dotLabel =
				dotState === "starting"
					? m["code.cloud.state_starting"]()
					: dotState === "failed"
						? m["code.cloud.error_unknown"]()
						: cloudEnv && dotState === "offline"
							? m["code.cloud.state_stopped"]()
							: expired
								? m["code.nav.credential_expired"]()
								: online
									? m["code.nav.connected"]()
									: m["code.nav.not_connected"]()}
			{@const offlineAge = formatCompactAge(device.lastSeenAt)}
			{@const cloudBusy = cloudEnv ? cloud.busy[cloudEnv.id] : undefined}
			<div>
				<!-- The machine group: the machine's header (row, status line, notices) is a heading
				     row, and its workspaces and sessions are its contents. No band or ground of its
				     own: spacing and weight do the grouping. -->
				<div class="mt-3 first:mt-0" data-testid="device-band">
					<!-- `nav-row`: the hover/focus scope of this row's `＋` and `⋯`
				     (see the style block); `group` stays for callers that find
				     the row by it. An offline machine is dimmed. -->
					<div
						class="nav-row group flex items-center gap-1 pr-1 {offline ? 'opacity-60' : ''}"
						data-testid="device-row"
						use:longPress={openMenu(deviceMenu)}
					>
						{#if device.status === "paired"}
							<button
								type="button"
								class="flex size-6 shrink-0 items-center justify-center rounded-lg text-ink-faint hover:bg-hover"
								aria-expanded={deviceExpanded}
								aria-label={deviceExpanded
									? m["code.nav.collapse"]({ name: device.name })
									: m["code.nav.expand"]({ name: device.name })}
								onclick={() => toggleDeviceCollapsed(device.id)}
							>
								<LucideChevronRight
									class="size-3 shrink-0 transition-transform {deviceExpanded ? 'rotate-90' : ''}"
								/>
							</button>
						{:else}
							<!-- A pending device has no subtree to collapse — a fixed
						     spacer keeps its row's name aligned with every paired
						     device's, whose chevron takes this same slot. -->
							<span class="size-6 shrink-0"></span>
						{/if}
						{#if device.status === "pending" || isDead}
							<span class="min-w-0 {row(false, false, true)}">
								<span class="size-2 shrink-0"></span>
								<span class="min-w-0 flex-1 truncate">{device.name}</span>
							</span>
						{:else}
							<a
								href="{base}/code?device={device.id}"
								class="min-w-0 {row(
									deviceActive && !selectedAgentId,
									deviceActive && !!selectedAgentId && !deviceExpanded,
									true
								)}"
								data-holds-selection={deviceActive && !!selectedAgentId && !deviceExpanded
									? ""
									: undefined}
								title={device.name}
							>
								<!-- The machine's state as a dot at the row's left: filled green
							     connected, hollow grey not. Words are kept for the states that
							     need them (a pill, below). -->
								<span
									role="img"
									aria-label={dotLabel}
									title={dotLabel}
									data-testid="device-status"
									data-status={dotState}
									class="size-2 shrink-0 rounded-full {dotState === 'expired' ||
									dotState === 'failed'
										? 'bg-danger'
										: dotState === 'starting'
											? 'animate-pulse bg-warn'
											: dotState === 'online'
												? 'bg-ok'
												: 'border border-line'}"
								></span>
								<span class="min-w-0 flex-1 truncate">{device.name}</span>
								{#if offline}
									<span
										class="shrink-0 text-xs font-normal text-ink-faint"
										data-testid="offline-since"
										>{offlineAge
											? m["code.nav.offline_since"]({ age: offlineAge })
											: m["code.nav.offline"]()}</span
									>
								{/if}
							</a>
						{/if}
						{#if device.status === "paired" && !isDead && !cloudEnv}
							<DeviceRunMode {device} />
						{/if}
						{#if device.status === "pending"}
							<!-- The fresh human approval review C2 calls for: a
						     machine that connected with a valid bearer waits
						     here until Confirm, and nothing is forwarded to
						     it before that click. These two stay on the row:
						     they are the whole point of a pending machine. -->
							<span class="{s.PILL} {s.PILL_TONES.warn}">
								{m["code.nav.pending"]()}
							</span>
							<button
								type="button"
								class="flex size-6 shrink-0 items-center justify-center rounded-lg text-ok hover:bg-ok-subtle"
								title={m["code.nav.confirm_title"]()}
								aria-label={m["code.nav.confirm_title"]()}
								onclick={() => void handleConfirm(device.id)}
							>
								<LucideCheck class="size-3.5" />
							</button>
							<button
								type="button"
								class="flex size-6 shrink-0 items-center justify-center rounded-lg text-ink-faint hover:bg-hover hover:text-danger"
								title={m["code.nav.reject_title"]()}
								aria-label={m["code.nav.reject_title"]()}
								onclick={() => (confirmRequest = { kind: "device", device })}
							>
								<LucideX class="size-3.5" />
							</button>
						{:else if isDead}
							<!-- A revoked-by-the-gateway row is a tombstone (never
						     reconnects under this machineId): no "Add workspace",
						     nothing to pair — the re-enroll banner below, and
						     removal from the list, which is its menu's only item. -->
							<span class="{s.PILL} {s.PILL_TONES.bad}">
								{m["code.nav.revoked"]()}
							</span>
							<RowMenu
								open={menuOpen(deviceMenu)}
								onOpenChange={setMenuOpen(deviceMenu)}
								label={m["code.nav.machine_settings"]()}
							>
								<DropdownMenu.Item
									class={MENU_ITEM_DANGER}
									onSelect={() => (confirmRequest = { kind: "device", device })}
								>
									<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
									{m["code.nav.remove"]()}
								</DropdownMenu.Item>
							</RowMenu>
						{:else}
							{#if device.cloudEnvironmentId}
								<span class="{s.PILL} bg-raised text-ink-muted" data-testid="cloud-badge">
									{m["code.cloud.badge"]()}
								</span>
							{/if}
							{#if expired}
								<span class="{s.PILL} {s.PILL_TONES.bad}" title={m["code.nav.credential_title"]()}>
									{m["code.nav.credential_expired"]()}
								</span>
							{/if}
							{#if !deviceExpanded && deviceCounts[device.id] !== undefined}
								<!-- The last-known count (`deviceCounts`, persisted
							     alongside the collapse state): a device collapsed
							     before it was ever expanded this session has none
							     yet, rather than fetching its subtree just to fill
							     a badge nobody asked to see (1b's lazy loading). -->
								<span
									class="{s.PILL} bg-raised text-ink-muted"
									data-testid="device-collapsed-count"
								>
									{m["code.nav.workspace_count"]({ count: deviceCounts[device.id] })}
								</span>
							{/if}
							<!-- A shortcut on a pointer that hovers (also in the menu,
						     which is all a touch screen shows). -->
							<button
								class="nav-reveal nav-plus flex size-6 shrink-0 items-center justify-center rounded-lg text-ink-faint hover:bg-hover hover:text-accent"
								title={m["code.nav.add_workspace_title"]()}
								aria-label={m["code.nav.add_workspace_title"]()}
								disabled={!online}
								onclick={() => (workspaceDialogFor = device.id)}
							>
								<LucidePlus class="size-3.5" />
							</button>
							<!-- Every action of the machine, the removal last. The row
						     itself is a link to the machine's page. -->
							<RowMenu
								open={menuOpen(deviceMenu)}
								onOpenChange={setMenuOpen(deviceMenu)}
								label={m["code.nav.machine_settings"]()}
							>
								<DropdownMenu.Item
									class={MENU_ITEM}
									disabled={!online}
									onSelect={() => (workspaceDialogFor = device.id)}
								>
									<LucidePlus class="size-4 opacity-90 dark:opacity-80" />
									{m["code.nav.add_workspace"]()}
								</DropdownMenu.Item>
								<DropdownMenu.Item class={MENU_ITEM} onSelect={() => (profilesFor = device)}>
									<LucideUsers class="size-4 opacity-90 dark:opacity-80" />
									{m["code.nav.profiles"]()}
								</DropdownMenu.Item>
								{#if !cloudEnv && displayRunMode(device)}
									<DropdownMenu.Item
										class={MENU_ITEM}
										data-testid="run-mode-details"
										onSelect={() => (runModeFor = device)}
									>
										<LucideInfo class="size-4 opacity-90 dark:opacity-80" />
										{m["code.nav.run_mode_details"]()}
									</DropdownMenu.Item>
								{/if}
								<!-- ADR 0107: this machine's asks never go to the decision-model reviewer. -->
								<DropdownMenu.CheckboxItem
									class={MENU_ITEM}
									checked={device.neverReview === true}
									title={m["code.auto.device.never_review_detail"]()}
									data-testid="never-review"
									onCheckedChange={(value) => void toggleNeverReview(device.id, value)}
								>
									<LucideShield class="size-4 opacity-90 dark:opacity-80" />
									<span class="min-w-0 flex-1">{m["code.auto.device.never_review"]()}</span>
									{#if device.neverReview}<LucideCheck class="size-4" />{/if}
								</DropdownMenu.CheckboxItem>
								<DropdownMenu.Separator class="my-1 h-px bg-sunken" />
								{#if cloudEnv}
									<!-- A cloud environment: its own lifecycle. Delete replaces Remove (it
								     removes the machine and the environment together). -->
									{#if cloudEnv.state === "stopped"}
										<DropdownMenu.Item
											class={MENU_ITEM}
											disabled={!!cloudBusy || cloudEnv.note !== null}
											data-testid="cloud-menu-start"
											onSelect={() => void startCloud(cloudEnv.id)}
										>
											<LucidePlay class="size-4 fill-current opacity-90 dark:opacity-80" />
											{m["code.cloud.start"]()}
										</DropdownMenu.Item>
									{:else}
										<DropdownMenu.Item
											class={MENU_ITEM}
											disabled={!!cloudBusy || cloudEnv.creating}
											title={cloudEnv.creating ? m["code.cloud.busy_reason"]() : undefined}
											data-testid="cloud-menu-stop"
											onSelect={() => void stopCloud(cloudEnv.id)}
										>
											<LucideSquare class="size-4 fill-current opacity-90 dark:opacity-80" />
											{m["code.cloud.stop"]()}
										</DropdownMenu.Item>
									{/if}
									<DropdownMenu.Item
										class={MENU_ITEM}
										data-testid="cloud-menu-rename"
										onSelect={() => (cloudPanel = { id: cloudEnv.id, kind: "rename" })}
									>
										<LucidePencil class="size-4 opacity-90 dark:opacity-80" />
										{m["code.cloud.rename"]()}
									</DropdownMenu.Item>
									<DropdownMenu.Item
										class={MENU_ITEM_DANGER}
										disabled={!!cloudBusy || cloudEnv.creating}
										title={cloudEnv.creating ? m["code.cloud.busy_reason"]() : undefined}
										data-testid="cloud-menu-delete"
										onSelect={() => (cloudPanel = { id: cloudEnv.id, kind: "delete" })}
									>
										<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
										{m["code.cloud.delete"]()}
									</DropdownMenu.Item>
								{:else}
									{#if canStopAgents && !device.cloudEnvironmentId}
										<DropdownMenu.Item
											class={MENU_ITEM}
											data-testid="stop-agents"
											onSelect={() => (confirmRequest = { kind: "agents-off", device })}
										>
											<LucideUnplug class="size-4 opacity-90 dark:opacity-80" />
											{m["code.nav.stop_agents"]()}
										</DropdownMenu.Item>
									{/if}
									<DropdownMenu.Item
										class={MENU_ITEM_DANGER}
										onSelect={() => (confirmRequest = { kind: "device", device })}
									>
										<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
										{m["code.nav.remove_machine_button"]()}
									</DropdownMenu.Item>
								{/if}
							</RowMenu>
						{/if}
					</div>
					{#if cloudEnv}
						<CloudEnvironmentStatus env={cloudEnv} />
						{#if cloudPanel?.id === cloudEnv.id}
							<CloudEnvironmentPanels
								env={cloudEnv}
								kind={cloudPanel.kind}
								onclose={() => (cloudPanel = null)}
							/>
						{/if}
					{/if}
					{#if device.reenroll}
						<div class="mb-1.5 ml-7 rounded-lg bg-sunken px-3 py-2 text-xs text-ink-muted">
							<p class="mb-1.5 flex items-center gap-1.5 font-medium">
								<LucideTriangleAlert class="size-3.5 shrink-0" />
								{device.reenroll === "revoked"
									? m["code.nav.reenroll_revoked"]()
									: m["code.nav.reenroll_idp"]()}
							</p>
							<div class="flex items-center gap-2 rounded-md border border-line bg-surface p-2">
								<pre
									class="min-w-0 flex-1 overflow-x-auto font-mono text-xs whitespace-pre text-ink">{reenrollCommand}</pre>
								<CopyToClipBoardBtn
									classNames="flex size-7 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-muted hover:bg-sunken"
									value={reenrollCommand}
								/>
							</div>
						</div>
					{/if}
					{#if device.status === "paired" && !isDead}
						{#if cloudEnv}
							<!-- Not the install-it-yourself cards: its galopin is the hosted image's. -->
							<CloudEnvironmentUpdate env={cloudEnv} agentVersion={device.agentVersion} />
						{:else}
							<DeviceUpgrade {device} origin={publicConfig.origin} />
						{/if}
					{/if}
				</div>
				{#if device.status === "paired" && !isDead && deviceExpanded}
					<!-- No gutter here: the machine row is the group's heading and
					     its workspaces start at the left edge, so the guide that
					     used to run under it (the ProjectsBranch idiom: nesting
					     drawn, not padded) has nothing left to mark. The vertical
					     space between machines, above, keeps the groups apart. -->
					<div class="pt-1 pb-2" data-testid="device-rail">
						{#if device.online === false || (tree?.off && tree.workspaces.length === 0)}
							<!-- Offline renders as a plain label, never a spinner (X4):
						     an unreachable machine is never even asked for its
						     tree (see `loadableDevices` above), so there is
						     nothing here to wait on. -->
							<p class="py-0.5 pl-2 text-xs text-ink-faint">
								{m["code.nav.offline_dot"]()}
							</p>
						{:else if tree && tree.workspaces.length === 0}
							<button
								class="flex items-center gap-1.5 py-0.5 pl-2 text-xs text-ink-faint hover:text-ink"
								onclick={() => (workspaceDialogFor = device.id)}
							>
								<LucidePlus class="size-3" />
								{m["code.nav.add_workspace"]()}
							</button>
						{:else}
							{#if tree?.off}
								<!-- The last read failed: the rows below are the last good ones. -->
								<p class="py-0.5 pl-2 text-xs text-ink-faint">
									{m["code.nav.offline_dot"]()}
								</p>
							{/if}
							{#each tree?.workspaces ?? [] as ws (ws.id)}
								{@const wsActive = ws.id === selectedWorkspaceId && deviceActive}
								{@const wsExpanded = isWorkspaceExpanded(device.id, ws.id)}
								{@const wsSessionCount = agentsOf(tree, ws.id).length}
								{@const wsLabel = workspaceLabel(ws)}
								{@const wsMenu = `w:${device.id}:${ws.id}`}
								<div>
									<div
										class="nav-row group flex items-center gap-1 pr-1"
										use:longPress={openMenu(wsMenu)}
									>
										<button
											type="button"
											class="flex size-6 shrink-0 items-center justify-center rounded-lg text-ink-faint hover:bg-hover"
											aria-expanded={wsExpanded}
											aria-label={wsExpanded
												? m["code.nav.collapse"]({ name: wsLabel })
												: m["code.nav.expand"]({ name: wsLabel })}
											onclick={() => toggleWorkspaceCollapsed(device.id, ws.id)}
										>
											<LucideChevronRight
												class="size-3 shrink-0 transition-transform {wsExpanded ? 'rotate-90' : ''}"
											/>
										</button>
										<!-- The folder's name, its full path as the tooltip (and
										     the first line of the menu, for a screen with no hover). -->
										<a
											href="{base}/code?device={device.id}&ws={ws.id}"
											class="min-w-0 {row(
												wsActive && !selectedAgentId,
												wsActive && !!selectedAgentId && !wsExpanded
											)}"
											title={ws.path || ws.name}
											data-holds-selection={wsActive && !!selectedAgentId && !wsExpanded
												? ""
												: undefined}
										>
											<LucideFolder class="size-3 shrink-0" />
											<span class="min-w-0 flex-1 truncate">{wsLabel}</span>
											{#if ws.branch}
												<!-- Worktree workspaces sit beside their source repo in
											     this same flat list (not nested under it) — the
											     branch badge is what marks the relationship, kept
											     simple rather than building a second tree level. -->
												<span
													class="flex shrink-0 items-center gap-0.5 text-xs text-ink-faint"
													title={m["code.nav.worktree_on"]({ branch: ws.branch })}
												>
													<LucideGitBranch class="size-2.5" />
													{ws.branch}
												</span>
											{/if}
											{#if !wsExpanded}
												<span
													class="{s.PILL} {s.PILL_TONES.neutral}"
													data-testid="workspace-collapsed-count"
												>
													{m["code.nav.session_count"]({ count: wsSessionCount })}
												</span>
											{/if}
										</a>
										<button
											class="nav-reveal nav-plus flex size-6 shrink-0 items-center justify-center rounded-lg text-ink-faint hover:bg-hover hover:text-accent"
											title={m["code.nav.start_session_title"]()}
											aria-label={m["code.nav.start_session_title"]()}
											onclick={() => (agentDialogFor = { device, workspace: ws })}
										>
											<LucidePlus class="size-3.5" />
										</button>
										<RowMenu
											open={menuOpen(wsMenu)}
											onOpenChange={setMenuOpen(wsMenu)}
											label={m["code.nav.workspace_actions"]()}
										>
											<DropdownMenu.Group>
												<DropdownMenu.GroupHeading
													class="px-2 pt-1 pb-1.5 text-xs break-all text-ink-faint select-text"
													data-testid="workspace-path"
												>
													{ws.path || ws.name}
												</DropdownMenu.GroupHeading>
											</DropdownMenu.Group>
											<DropdownMenu.Item
												class={MENU_ITEM}
												onSelect={() => (agentDialogFor = { device, workspace: ws })}
											>
												<LucidePlus class="size-4 opacity-90 dark:opacity-80" />
												{m["code.nav.new_session"]()}
											</DropdownMenu.Item>
											<DropdownMenu.Item
												class={MENU_ITEM}
												onSelect={() => (renameFor = { device, workspace: ws })}
											>
												<LucidePencil class="size-4 opacity-90 dark:opacity-80" />
												{m["code.nav.rename"]()}
											</DropdownMenu.Item>
											{#if ws.isGitRepo}
												<!-- Only a git repo can be branched into a worktree;
											     a plain directory workspace has no repo to run
											     `git worktree add` against. -->
												<DropdownMenu.Item
													class={MENU_ITEM}
													onSelect={() => (worktreeFor = { device, workspace: ws })}
												>
													<LucideGitBranch class="size-4 opacity-90 dark:opacity-80" />
													{m["code.nav.new_worktree"]()}
												</DropdownMenu.Item>
											{/if}
											<DropdownMenu.Item
												class={MENU_ITEM}
												onSelect={() =>
													(confirmRequest = { kind: "workspace", device, workspace: ws })}
											>
												<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
												{m["code.nav.archive"]()}
											</DropdownMenu.Item>
										</RowMenu>
									</div>
									{#if wsExpanded}
										<!-- One rail under the workspace, tight: a session's title
										     starts right of the workspace's folder icon. Delegates and
										     subtasks hang off their parent by a thin connector of
										     their own (a left border, no further indent step). -->
										{#snippet sessionRow(
											agent: CodeAgentSession,
											kind: "root" | "delegate" | "subtask"
										)}
											{@const agentActive = agent.id === selectedAgentId}
											{@const kids = parentRow(agent, tree?.agents ?? [], tree?.workspaces ?? [])}
											{@const cancelledSub =
												!!agent.parentId &&
												!!agent.cancelled &&
												agent.state !== "running" &&
												agent.state !== "waiting-permission"}
											{@const ownWaiting = agent.state === "waiting-permission"}
											{@const needsYou = !cancelledSub && (ownWaiting || !!kids?.waiting)}
											{@const mark =
												kind === "root"
													? sessionMark({
															deviceId: device.id,
															sessionId: agent.id,
															online: online && !tree?.off,
															session: agent,
															agents: tree?.agents ?? [],
															pending,
														})
													: null}
											{@const age = ageOf(agent.updatedAt)}
											{@const sessionMenu = `a:${device.id}:${agent.id}`}
											{@const iconSize = kind === "subtask" ? "size-3" : "size-3.5"}
											<div
												class="nav-row group flex items-center gap-1 pr-1"
												data-testid="session-row"
												data-kind={kind}
												use:longPress={openMenu(sessionMenu)}
											>
												<a
													href="{base}/code?device={device.id}&ws={ws.id}&agent={agent.id}"
													class="min-w-0 {row(agentActive)} {kind === 'subtask'
														? 'text-[0.8rem]'
														: ''}"
													title={agentDisplayTitle(agent.title, ws, m["code.nav.new_session"]())}
												>
													<span class="min-w-0 flex-1 truncate"
														>{agentDisplayTitle(agent.title, ws, m["code.nav.new_session"]())}</span
													>
													{#if isScheduledTitle(agent.title)}
														<LucideClock
															class="size-3 shrink-0 text-ink-faint"
															title={m["code.nav.scheduled_title"]()}
															data-testid="scheduled-badge"
														/>
													{/if}
													{#if mark}
														<SessionMark
															{mark}
															title={mark === "working"
																? m["code.nav.state_running"]()
																: ownWaiting
																	? m["code.nav.waiting_title"]()
																	: m["code.nav.sub_waiting_title"]()}
															testid={mark === "needs-you" ? "waiting-approval" : undefined}
														/>
													{:else if kind === "root" && (needsYou || agent.state === "running")}
														<!-- An offline computer's state is old news: no mark. -->
													{:else if cancelledSub}
														<span
															class="shrink-0 rounded-sm bg-sunken px-1 text-xs font-medium text-ink-faint"
															title={m["code.nav.cancelled_title"]()}
															data-testid="subagent-cancelled">{m["code.nav.cancelled"]()}</span
														>
													{:else if needsYou}
														<!-- Waiting for the person: an approval or a
														     question is open on it (or on a subagent
														     under it). Amber, and named for a screen reader. -->
														<span
															class="flex shrink-0 items-center text-warn"
															title={ownWaiting
																? m["code.nav.waiting_title"]()
																: m["code.nav.sub_waiting_title"]()}
															data-testid="waiting-approval"
															data-state="needs-you"
														>
															<LucideCircleHelp class={iconSize} aria-hidden="true" />
															<span class="sr-only">{m["code.nav.needs_you"]()}</span>
														</span>
													{:else if agent.state === "running"}
														<span
															class="flex shrink-0 items-center text-accent"
															title={m["code.nav.state_running"]()}
															data-state="running"
														>
															<LucideRefreshCw class="{iconSize} animate-spin" aria-hidden="true" />
															<span class="sr-only">{m["code.nav.state_running"]()}</span>
														</span>
													{:else if agent.state === "error"}
														<span
															class="flex shrink-0 items-center text-danger"
															title={m["code.nav.state_error"]()}
															data-state="error"
														>
															<LucideTriangleAlert class={iconSize} aria-hidden="true" />
															<span class="sr-only">{m["code.nav.state_error"]()}</span>
														</span>
													{/if}
													<!-- Idle is the common case and draws nothing. -->
													{#if age && !mark}
														<time
															class="shrink-0 text-xs font-normal text-ink-faint tabular-nums"
															datetime={agent.updatedAt}
															data-testid="session-age">{age}</time
														>
													{/if}
												</a>
												<RowMenu
													open={menuOpen(sessionMenu)}
													onOpenChange={setMenuOpen(sessionMenu)}
													label={m["code.nav.session_actions"]()}
												>
													{#if page.data.codeSchedulesEnabled === true}
														<DropdownMenu.Item
															class={MENU_ITEM}
															onSelect={() =>
																goto(
																	`${base}/tools/schedules?kind=agent&new=1&device=${device.id}&ws=${agent.workspaceId}&agent=${agent.id}`
																)}
														>
															<LucideClock class="size-4 opacity-90 dark:opacity-80" />
															{m["code.nav.schedule_this"]()}
														</DropdownMenu.Item>
													{/if}
													{#if !agent.parentId}
														<!-- Permissions belong to the session, so the item
														     lives on its row's menu, next to rename and
														     archive; the dialog reads that session's rules
														     itself. A subagent follows its root's setting
														     and has no rules of its own to read. -->
														<DropdownMenu.Item
															class={MENU_ITEM}
															onSelect={() => (permissionsFor = { device, agent })}
														>
															<LucideShield class="size-4 opacity-90 dark:opacity-80" />
															{m["code.nav.permissions"]()}
														</DropdownMenu.Item>
													{/if}
													<DropdownMenu.Item
														class={MENU_ITEM}
														onSelect={() => (renameAgentFor = { device, agent })}
													>
														<LucidePencil class="size-4 opacity-90 dark:opacity-80" />
														{m["code.nav.rename"]()}
													</DropdownMenu.Item>
													<DropdownMenu.Item
														class={MENU_ITEM}
														onSelect={() => (confirmRequest = { kind: "agent", device, agent })}
													>
														<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
														{m["code.nav.archive"]()}
													</DropdownMenu.Item>
													<DropdownMenu.Item
														class={MENU_ITEM_DANGER}
														onSelect={() =>
															(confirmRequest = { kind: "agent-delete", device, agent })}
													>
														<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
														{m["code.nav.delete"]()}
													</DropdownMenu.Item>
												</RowMenu>
											</div>
										{/snippet}
										<div class="ml-3 border-l border-line pl-2" data-testid="workspace-rail">
											{#each nestSessions(agentsOf(tree, ws.id)) as node (node.agent.id)}
												{@const agent = node.agent}
												{@const sub = subagentRow(
													agent,
													tree?.agents ?? [],
													tree?.workspaces ?? []
												)}
												{@const spawned = spawnedRow(
													agent,
													tree?.agents ?? [],
													tree?.workspaces ?? []
												)}
												{@const childKey = `${device.id}:${agent.id}`}
												{@const childrenOpen = expandedChildren.has(childKey)}
												{@const shownChildren = node.children.filter(
													(child, index) =>
														childrenOpen ||
														index < CHILDREN_SHOWN ||
														child.agent.id === selectedAgentId
												)}
												{@const hiddenChildren = node.children.length - shownChildren.length}
												<div>
													{@render sessionRow(agent, "root")}
													<!-- A row whose parent is not listed here (another
													     workspace, archived, hidden) stays top-level, and
													     still says where it came from. -->
													{#if spawned}
														{#if !spawned.gone && spawned.workspaceId}
															<a
																href="{base}/code?device={device.id}&ws={spawned.workspaceId}&agent={spawned.sessionId}"
																class="flex min-w-0 items-center gap-1 pl-2 text-xs text-ink-faint hover:text-ink"
																data-testid="spawned-from"
															>
																<LucideGitFork class="size-3 shrink-0" />
																<span class="truncate"
																	>{spawned.elsewhere
																		? m["code.nav.spawned_by_elsewhere"]({
																				title: spawned.title,
																				where: spawned.elsewhere,
																			})
																		: m["code.nav.spawned_by"]({ title: spawned.title })}</span
																>
															</a>
														{:else}
															<p
																class="flex min-w-0 items-center gap-1 pl-2 text-xs text-ink-faint italic"
																data-testid="spawned-from"
															>
																<LucideGitFork class="size-3 shrink-0" />
																<span class="truncate"
																	>{m["code.nav.spawned_by_gone"]({ title: spawned.title })}</span
																>
															</p>
														{/if}
													{/if}
													{#if sub}
														{#if sub.parentWorkspaceId}
															<a
																href="{base}/code?device={device.id}&ws={sub.parentWorkspaceId}&agent={sub.parentId}"
																class="block truncate pl-2 text-xs text-ink-faint hover:text-ink"
																data-testid="subagent-from"
																>{sub.elsewhere
																	? m["code.nav.from_elsewhere"]({
																			title: sub.parentTitle ?? "",
																			where: sub.elsewhere,
																		})
																	: m["code.nav.from"]({ title: sub.parentTitle ?? "" })}</a
															>
														{:else}
															<p
																class="truncate pl-2 text-xs text-ink-faint"
																data-testid="subagent-from"
															>
																{m["code.nav.from_unlisted"]()}
															</p>
														{/if}
													{/if}
													{#if node.children.length > 0}
														<div
															class="ml-2 border-l border-line pl-1.5"
															role="group"
															aria-label={m["code.nav.children_of"]({ title: agent.title })}
															data-testid="session-children"
														>
															{#each shownChildren as child (child.agent.id)}
																{@render sessionRow(child.agent, child.kind)}
															{/each}
															{#if hiddenChildren > 0}
																<button
																	type="button"
																	class="flex h-6 items-center rounded-md px-2 text-xs text-ink-faint hover:bg-hover hover:text-ink"
																	data-testid="children-more"
																	aria-expanded="false"
																	onclick={() => toggleChildren(childKey)}
																>
																	{m["code.nav.more_children"]({ count: hiddenChildren })}
																</button>
															{:else if childrenOpen && node.children.length > CHILDREN_SHOWN}
																<button
																	type="button"
																	class="flex h-6 items-center rounded-md px-2 text-xs text-ink-faint hover:bg-hover hover:text-ink"
																	data-testid="children-more"
																	aria-expanded="true"
																	onclick={() => toggleChildren(childKey)}
																>
																	{m["code.nav.fewer_children"]()}
																</button>
															{/if}
														</div>
													{/if}
												</div>
											{/each}
											{#if !tree?.agents.some((a) => a.workspaceId === ws.id)}
												<!-- An empty workspace offers its first session where that
												     session's row will be. -->
												<div class="nav-row flex items-center gap-1 pr-1">
													<button
														type="button"
														class="min-w-0 {row(false)}"
														data-testid="workspace-create-session"
														aria-label="{m['code.nav.create_session']()} · {wsLabel}"
														onclick={() => (agentDialogFor = { device, workspace: ws })}
													>
														<LucidePlus class="size-3.5 shrink-0" />
														<span class="min-w-0 flex-1 truncate"
															>{m["code.nav.create_session"]()}</span
														>
													</button>
												</div>
											{/if}
										</div>
									{/if}
								</div>
							{/each}
						{/if}
					</div>
				{/if}
			</div>
		{/each}
	{/if}
	{#if inSidebar && !codeDeviceList.loading && !noDevices}
		{@render tools()}
	{/if}
</div>

{#if pairingOpen}
	<PairDeviceDialog onclose={() => (pairingOpen = false)} onpaired={handlePaired} />
{/if}

{#if permissionsFor}
	<!-- The Permissions detail renders as a dialog over the panel: the person
	     usually opens it mid-turn and keeps the transcript and its approval
	     cards in view. It reads its session's rules itself, so it can be
	     opened for any row's menu, selected or not. On a phone the drawer's
	     own tree holds the menu, and the dialog overlays the open drawer. -->
	<PermissionsDialog
		deviceId={permissionsFor.device.id}
		agentId={permissionsFor.agent.id}
		mode={stepOf(permissionsFor.agent.permissionMode, permissionsFor.agent.autoClasses)}
		device={permissionsFor.device}
		subagent={Boolean(permissionsFor.agent.parentId)}
		onclose={() => (permissionsFor = null)}
	/>
{/if}

{#if workspaceDialogFor}
	<WorkspaceDialog
		deviceId={workspaceDialogFor}
		onclose={() => (workspaceDialogFor = null)}
		oncreated={(workspace) => {
			// The daemon owns the truth; reload the tree and drop the person
			// on the workspace they just made — staying wherever they were
			// would leave the fresh row unselected and the panel pointing at
			// something they have already moved past. Navigation also closes
			// the drawer.
			const id = workspaceDialogFor;
			workspaceDialogFor = null;
			if (id) {
				void reloadDevice(id);
				void goto(`${base}/code?device=${id}&ws=${workspace.id}`, { reset: false });
			}
		}}
	/>
{/if}

{#if agentDialogFor}
	<!-- The computer whose row was pressed, which need not be the one that is open. -->
	{@const dialogWorkspace = agentDialogFor.workspace}
	{@const dialogDevice = agentDialogFor.device.id}
	<AgentDialog
		deviceId={dialogDevice}
		workspace={dialogWorkspace}
		onclose={() => (agentDialogFor = null)}
		oncreated={(agent) => {
			// The daemon owns the truth; reload the tree and take the person
			// straight to the new session. Navigation also closes the drawer.
			// Read the block's consts before clearing agentDialogFor: they are
			// derived from it, and the {#if} tears down as soon as it is null.
			const deviceId = dialogDevice;
			const workspaceId = dialogWorkspace.id;
			agentDialogFor = null;
			void reloadDevice(deviceId);
			void goto(`${base}/code?device=${deviceId}&ws=${workspaceId}&agent=${agent.id}`, {
				reset: false,
			});
		}}
	/>
{/if}

{#if confirmRequest}
	{@const request = confirmRequest}
	{#if request.kind === "agent"}
		<CodeConfirmDialog
			title={m["code.nav.archive_session"]()}
			target={request.agent.title}
			message={m["code.nav.archive_session_message"]()}
			confirmLabel={m["code.nav.archive_session"]()}
			busyLabel={m["code.nav.archiving"]()}
			onconfirm={() => handleArchiveAgent(request.device, request.agent)}
			onclose={() => (confirmRequest = null)}
		/>
	{:else if request.kind === "agent-delete"}
		<CodeConfirmDialog
			title={m["code.nav.delete_session"]()}
			target={request.agent.title}
			message={m["code.nav.delete_session_message"]()}
			confirmLabel={m["code.nav.delete_session"]()}
			busyLabel={m["code.nav.deleting"]()}
			onconfirm={() => handleDeleteAgent(request.device, request.agent)}
			onclose={() => (confirmRequest = null)}
		/>
	{:else if request.kind === "device"}
		<CodeConfirmDialog
			title={request.device.status === "pending"
				? m["code.nav.reject_title"]()
				: m["code.nav.remove_machine"]()}
			target={request.device.name}
			message={request.device.status === "pending"
				? m["code.nav.reject_message"]()
				: request.device.reenroll === "revoked"
					? m["code.nav.remove_message"]()
					: m["code.nav.revoke_message"]()}
			confirmLabel={request.device.status === "pending"
				? m["code.nav.reject_machine"]()
				: m["code.nav.remove_machine_button"]()}
			busyLabel={request.device.status === "pending"
				? m["code.nav.revoking"]()
				: m["code.nav.removing"]()}
			onconfirm={() => handleRevoke(request.device)}
			onclose={() => (confirmRequest = null)}
		/>
	{:else if request.kind === "agents-off"}
		<CodeConfirmDialog
			title={m["code.nav.stop_agents_title"]()}
			target={request.device.name}
			message={m["code.nav.stop_agents_message"]()}
			confirmLabel={m["code.nav.stop_agents"]()}
			busyLabel={m["code.nav.stopping"]()}
			icon={LucideUnplug}
			onconfirm={() => handleStopAgents(request.device.id)}
			onclose={() => (confirmRequest = null)}
		/>
	{:else}
		<CodeConfirmDialog
			title={m["code.nav.archive_workspace"]()}
			target={request.workspace.name}
			message={m["code.nav.archive_workspace_message"]()}
			confirmLabel={m["code.nav.archive_workspace"]()}
			busyLabel={m["code.nav.archiving"]()}
			checkboxLabel={request.workspace.worktreeOf ? m["code.nav.remove_worktree"]() : undefined}
			onconfirm={(removeWorktree) =>
				handleArchiveWorkspace(request.device, request.workspace, removeWorktree)}
			onclose={() => (confirmRequest = null)}
		/>
	{/if}
{/if}

{#if runModeFor}
	<DeviceRunModeDialog device={runModeFor} onclose={() => (runModeFor = null)} />
{/if}
{#if profilesFor}
	<MachineProfilesDialog device={profilesFor} onclose={() => (profilesFor = null)} />
{/if}

{#if renameFor}
	<WorkspaceRenameDialog
		deviceId={renameFor.device.id}
		workspace={renameFor.workspace}
		onclose={() => (renameFor = null)}
		onrenamed={() => {
			const id = renameFor?.device.id;
			renameFor = null;
			if (id) void reloadDevice(id);
		}}
	/>
{/if}

{#if worktreeFor}
	{@const dialogDevice = worktreeFor.device}
	{@const dialogWorkspace = worktreeFor.workspace}
	<WorktreeDialog
		deviceId={dialogDevice.id}
		workspace={dialogWorkspace}
		onclose={() => (worktreeFor = null)}
		oncreated={(workspace) => {
			// Read the block's consts before clearing worktreeFor: they are
			// derived from it, and the {#if} tears down as soon as it is
			// null, same trap AgentDialog's own oncreated hit first.
			const deviceId = dialogDevice.id;
			worktreeFor = null;
			void reloadDevice(deviceId);
			void goto(`${base}/code?device=${deviceId}&ws=${workspace.id}`, { reset: false });
		}}
	/>
{/if}

{#if renameAgentFor}
	<AgentRenameDialog
		deviceId={renameAgentFor.device.id}
		agent={renameAgentFor.agent}
		onclose={() => (renameAgentFor = null)}
		onrenamed={() => {
			const id = renameAgentFor?.device.id;
			renameAgentFor = null;
			if (id) void reloadDevice(id);
		}}
	/>
{/if}

<style>
	/* A row's ＋ and ⋯ show on hover and on keyboard focus anywhere inside the
	   row on a pointer that can hover; a touch screen has no hover, so ⋯ is
	   always there (a 44px target) and the ＋ shortcut is left to its menu.
	   The buttons keep their slot either way, so a row never shifts. */
	@media (hover: hover) {
		:global(.nav-reveal) {
			opacity: 0;
		}
		:global(.nav-row:hover .nav-reveal),
		:global(.nav-row:focus-within .nav-reveal),
		:global(.nav-reveal[data-state="open"]),
		:global(.nav-reveal:focus-visible) {
			opacity: 1;
		}
	}
	@media (hover: none) {
		:global(.nav-plus) {
			display: none;
		}
		:global(.nav-kebab) {
			width: 2.75rem;
			height: 2.75rem;
			margin-right: -0.25rem;
		}
	}
</style>
