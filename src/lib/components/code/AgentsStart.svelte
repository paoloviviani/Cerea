<!--
	The Computers page: /code with no session or workspace open, once a computer is paired. The
	sessions that wait for you, then one block per computer with its workspaces and their latest
	sessions; a computer used only for connectors has one line. On a phone it is the first thing
	seen, so it does not depend on the sidebar.

	It reads what the sidebar fills (the device list and the tree cache) and, as on a phone no
	sidebar list may be mounted, asks for the trees through the same shared reads and the same
	shared poll: no endpoint and no loop of its own. The ⋯ menus of a computer, of a workspace
	and of a session are the Computers tree's.
-->
<script lang="ts">
	import { onMount } from "svelte";
	import { page } from "$app/state";
	import { m } from "#lib/paraglide/messages.js";
	import { base } from "#lib/utils/base.ts";
	import { agentDisplayTitle } from "#lib/utils/codeAgentTitle.ts";
	import { workspaceLabel } from "#lib/utils/codeSubagents.ts";
	import { pendingSessions, waitingSessions, type StartMachine } from "#lib/utils/agentsStart.ts";
	import { topLevelSessions, liveSessionIds, recentFirst } from "#lib/utils/sessionMark.ts";
	import { formatCompactAge } from "#lib/utils/relativeTime.ts";
	import { usePublicConfig } from "#lib/utils/PublicConfig.svelte.ts";
	import { longPress } from "#lib/utils/longPress.ts";
	import { visibleInterval } from "#lib/utils/visibleInterval.ts";
	import { DEVICE_DOT, deviceState } from "#lib/utils/deviceState.ts";
	import { engineLabel } from "#lib/utils/engineLabel.ts";
	import type { CodeDeviceView } from "#lib/codeApi.ts";
	import type { CodeAgentSession, CodeWorkspace } from "#lib/types/CodeAgent.ts";
	import { codeDeviceList, refreshCodeDevices } from "#lib/stores/codeDeviceList.svelte.ts";
	import { codeNeedsYou } from "#lib/stores/codeNeedsYou.svelte.ts";
	import { markOfSession, visibleSessions } from "#lib/stores/codeComputers.svelte.ts";
	import { cloudFor, useCloudPoll } from "#lib/stores/cloudEnvironments.svelte.ts";
	import {
		bindCodeCacheOwner,
		codeTreeCache,
		isCodeTreeFresh,
		loadDeviceTree,
		useCodeTreePoll,
	} from "#lib/stores/codeTreeCache.svelte.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonRows from "#lib/components/skeleton/SkeletonRows.svelte";
	import SessionMark from "../nav/SessionMark.svelte";
	import NewAgentSession from "./NewAgentSession.svelte";
	import PendingComputers from "./PendingComputers.svelte";
	import PairDeviceDialog from "./PairDeviceDialog.svelte";
	import RowMenu from "./RowMenu.svelte";
	import DeviceMenuItems from "./DeviceMenuItems.svelte";
	import DeviceDialogs, { type DeviceRequest } from "./DeviceDialogs.svelte";
	import WorkspaceMenuItems from "./WorkspaceMenuItems.svelte";
	import WorkspaceDialogs, { type WorkspaceRequest } from "./WorkspaceDialogs.svelte";
	import SessionMenuItems from "./SessionMenuItems.svelte";
	import SessionDialogs, { type SessionRequest } from "./SessionDialogs.svelte";
	import ComputerAgents from "./ComputerAgents.svelte";
	import CloudCards from "./CloudCards.svelte";
	import CloudCreateButton from "./CloudCreateButton.svelte";
	import CloudEnvironmentStatus from "./CloudEnvironmentStatus.svelte";
	import CloudEnvironmentPanels from "./CloudEnvironmentPanels.svelte";
	import CloudEnvironmentUpdate from "./CloudEnvironmentUpdate.svelte";
	import DeviceUpgrade from "./DeviceUpgrade.svelte";
	import LucidePlus from "~icons/lucide/plus";
	import LucideFolder from "~icons/lucide/folder";
	import LucideGitBranch from "~icons/lucide/git-branch";
	import LucideCloud from "~icons/lucide/cloud";
	import LucideCodeXml from "~icons/lucide/code-xml";
	import LucideSquareTerminal from "~icons/lucide/square-terminal";

	interface Props {
		/** Opens the drawer with the Agents panel: its workspaces, terminals and files. */
		onopenpanel: () => void;
	}
	let { onopenpanel }: Props = $props();

	const publicConfig = usePublicConfig();

	/** A workspace lists this many sessions; the rest are on its own screen. */
	const SHOWN = 3;

	const paired = $derived(
		codeDeviceList.devices.filter((d) => d.status === "paired" && d.reenroll !== "revoked")
	);
	const online = $derived(paired.filter((d) => d.online !== false));
	// Computers used only for connectors run no session: they do not count here.
	const noneOnline = $derived(online.length === 0);
	const allOffline = $derived(paired.length > 0 && online.length === 0);

	$effect(() => {
		bindCodeCacheOwner(page.data.user?.id);
	});
	$effect(() => {
		for (const device of online) {
			if (!isCodeTreeFresh(device.id) && !(device.id in codeTreeCache.trees))
				void loadDeviceTree(device.id);
		}
	});

	let now = $state(Date.now());
	onMount(() => {
		const stopClock = visibleInterval(() => (now = Date.now()), 30_000);
		for (const device of online) {
			if (!isCodeTreeFresh(device.id)) void loadDeviceTree(device.id);
		}
		const stopPoll = useCodeTreePoll(() => online.map((d) => d.id));
		const stopCloudPoll = useCloudPoll();
		return () => {
			stopClock();
			stopPoll();
			stopCloudPoll();
		};
	});

	const machines = $derived<StartMachine[]>(
		paired.flatMap((device) => {
			const tree = codeTreeCache.trees[device.id];
			return tree
				? [
						{
							id: device.id,
							name: device.name,
							online: device.online !== false && !tree.off,
							agents: tree.agents,
							workspaces: tree.workspaces,
						},
					]
				: [];
		})
	);
	const waiting = $derived(waitingSessions(machines, pendingSessions(codeNeedsYou.pending)));
	const loading = $derived(online.some((d) => !(d.id in codeTreeCache.trees)));
	// Every online computer was asked and none answered.
	const unreachable = $derived(
		online.length > 0 && !loading && online.every((d) => codeTreeCache.trees[d.id]?.off)
	);

	const time = (session: CodeAgentSession) => new Date(session.updatedAt).getTime() || 0;

	/** Every computer but the waiting ones: online first, those for connectors after those with
	 * agents, offline last. Within each, the list's own order. */
	const computers = $derived(
		[
			...codeDeviceList.devices
				.filter((d) => d.status !== "pending")
				.map((device) => ({ device, connectorsOnly: false })),
			...codeDeviceList.connectorsOnly.map((device) => ({ device, connectorsOnly: true })),
		]
			.map(({ device, connectorsOnly }) => {
				const cloudEnv = cloudFor(device.cloudEnvironmentId);
				const revoked = device.reenroll === "revoked";
				const state = deviceState(device, cloudEnv);
				const reachable = !revoked && (cloudEnv ? state === "online" : device.online !== false);
				const tree = connectorsOnly ? undefined : codeTreeCache.trees[device.id];
				const sessions = topLevelSessions(visibleSessions(device.id, tree?.agents ?? [])).sort(
					(a, b) => time(b) - time(a)
				);
				const live = liveSessionIds(
					device.id,
					tree?.agents ?? [],
					pendingSessions(codeNeedsYou.pending)
				);
				return {
					device,
					connectorsOnly,
					cloudEnv,
					revoked,
					state: revoked ? ("offline" as const) : state,
					reachable,
					rank: !reachable ? 2 : connectorsOnly ? 1 : 0,
					tree,
					workspaces: (tree?.workspaces ?? []).map((workspace) => {
						const all = sessions.filter((x) => x.workspaceId === workspace.id);
						const shown = recentFirst(
							all,
							(x) => x.updatedAt,
							SHOWN,
							(x) => live.has(x.id)
						);
						return { workspace, sessions: all, shown };
					}),
				};
			})
			.sort((a, b) => a.rank - b.rank)
	);

	function statusOf(device: CodeDeviceView, reachable: boolean): string {
		if (reachable) return m["code.start.online"]();
		const age = formatCompactAge(device.lastSeenAt, now);
		return age ? m["code.start.offline_seen"]({ age }) : m["code.start.offline"]();
	}

	const titleOf = (session: CodeAgentSession, workspace: CodeWorkspace | undefined) =>
		agentDisplayTitle(session.title, workspace, m["code.nav.new_session"]());
	const workspaceHref = (deviceId: string, workspaceId: string) =>
		`${base}/code?device=${deviceId}&ws=${workspaceId}`;
	const sessionHref = (deviceId: string, session: CodeAgentSession) =>
		`${workspaceHref(deviceId, session.workspaceId)}&agent=${session.id}`;

	let newOpen = $state(false);
	let pairing = $state(false);
	let workspaceRequest = $state<WorkspaceRequest | null>(null);
	let deviceRequest = $state<DeviceRequest | null>(null);
	// Counts the closed dialogs, so that the agents blocks read their profiles again.
	let dialogsClosed = $state(0);
	let sessionRequest = $state<SessionRequest | null>(null);
	/** The row whose ⋯ menu is open: a computer's id, `computer:workspace`, or a session's
	 * `sessionMenuId`. */
	let menuOpenId = $state<string | null>(null);
	function setMenuOpen(id: string, open: boolean) {
		if (open) menuOpenId = id;
		else if (menuOpenId === id) menuOpenId = null;
	}
	const ownModelsOff = (device: CodeDeviceView) =>
		page.data.codeOwnModels === false && device.policy?.ownModelsPaired === true;

	/** A session that waits is on the page twice, and each row has a menu of its own. */
	const sessionMenuId = (list: "waiting" | "workspace", deviceId: string, sessionId: string) =>
		`${list}:${deviceId}:${sessionId}`;
	/** The cloud environment whose rename or delete form is open under its name. */
	let cloudPanel = $state<{ id: string; kind: "rename" | "delete" } | null>(null);

	const ICON =
		"flex size-7 shrink-0 items-center justify-center rounded-md text-ink-faint hover:bg-hover hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden data-[state=open]:bg-sunken max-sm:size-11";
	const SESSION_ROW =
		"flex min-h-8 min-w-0 items-center gap-2 rounded-md pr-2 text-sm text-ink-muted hover:bg-hover hover:text-ink max-sm:min-h-11";
	const SESSION_LINK =
		"flex min-w-0 flex-1 items-center gap-3 self-stretch rounded-md pl-8 no-underline focus-visible:shadow-focus focus-visible:outline-hidden";
</script>

{#snippet sessionMenu(id: string, device: CodeDeviceView, session: CodeAgentSession)}
	<RowMenu
		open={menuOpenId === id}
		onOpenChange={(open) => setMenuOpen(id, open)}
		label={m["code.nav.session_actions"]()}
		triggerClass={ICON}
		iconClass="size-4"
	>
		<SessionMenuItems
			{device}
			agent={session}
			onrequest={(request) => (sessionRequest = request)}
		/>
	</RowMenu>
{/snippet}

<div
	class="pointer-events-auto scrollbar-custom min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-8 sm:py-8"
	data-testid="agents-start"
>
	<div class="mx-auto flex w-full max-w-3xl flex-col gap-6">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<h1 class={s.PAGE_TITLE}>{m["code.start.title"]()}</h1>
			<div class="flex flex-wrap gap-2">
				<button type="button" class={s.SECONDARY} onclick={() => (pairing = true)}>
					{m["code.nav.pair_device"]()}
				</button>
				<CloudCreateButton variant="page" />
				<button
					type="button"
					class={s.PRIMARY}
					disabled={noneOnline}
					onclick={() => (newOpen = true)}
				>
					<LucideSquareTerminal class="size-4" />
					{m["code.nav.new_session"]()}
				</button>
			</div>
		</div>
		<PendingComputers askReject />
		<div class="-mx-2 not-has-[*]:hidden"><CloudCards /></div>
		{#if allOffline}
			<p class="text-sm text-ink-muted" data-testid="agents-start-offline">
				{m["code.start.all_offline"]()}
			</p>
		{:else if unreachable}
			<p class="text-sm text-warn" data-testid="agents-start-unreachable">
				{m["code.start.unreachable"]()}
			</p>
		{/if}

		{#if waiting.length > 0}
			<section data-testid="agents-start-waiting">
				<h2 class="mb-1.5 text-sm font-medium text-ink">{m["code.start.waiting"]()}</h2>
				<ul class="flex flex-col divide-y divide-line rounded-lg border border-line bg-surface">
					{#each waiting as row (`${row.machine.id}:${row.session.id}`)}
						{@const device = paired.find((d) => d.id === row.machine.id)}
						{@const menuId = sessionMenuId("waiting", row.machine.id, row.session.id)}
						<li
							class="flex min-w-0 items-center pr-4 hover:bg-hover"
							use:longPress={() => (menuOpenId = menuId)}
						>
							<a
								href={sessionHref(row.machine.id, row.session)}
								class="flex min-w-0 flex-1 items-center gap-3 py-2.5 pr-2 pl-4 no-underline"
								data-testid="agents-start-row"
							>
								<span class="min-w-0 flex-1">
									<span class="block truncate text-sm text-ink"
										>{titleOf(row.session, row.workspace)}</span
									>
									<span class="block truncate text-xs text-ink-faint">
										{[row.machine.name, row.workspace && workspaceLabel(row.workspace)]
											.filter(Boolean)
											.join(" · ")}
									</span>
								</span>
								<SessionMark mark="needs-you" />
							</a>
							{#if device}
								{@render sessionMenu(menuId, device, row.session)}
							{/if}
						</li>
					{/each}
				</ul>
			</section>
		{/if}

		{#each computers as computer (computer.device.id)}
			{@const device = computer.device}
			{@const readFailed = computer.reachable && !!computer.tree?.off}
			<!-- As in the tree, a cloud environment is never dimmed: its own state words say it. Nor is
			     the update of an offline computer, which is there to be read and copied. -->
			{@const dimmed = computer.reachable || computer.cloudEnv ? "" : "opacity-60"}
			<section class="min-w-0" data-testid="computer-block">
				<div class="flex min-w-0 items-center gap-2 {dimmed}" data-testid="computer-head">
					<span
						class="size-2 shrink-0 rounded-full {DEVICE_DOT[computer.state]}"
						data-testid="computer-dot"
						data-status={computer.state}
						aria-hidden="true"
					></span>
					<h2 class="min-w-0 truncate text-sm font-medium text-ink">{device.name}</h2>
					{#if computer.cloudEnv}
						<LucideCloud class="size-3.5 shrink-0 text-ink-faint" aria-hidden="true" />
					{/if}
					<span class="min-w-0 flex-1 text-xs text-ink-faint" data-testid="computer-state">
						{#if computer.revoked}
							{m["code.nav.reenroll_revoked"]()}
						{:else if computer.connectorsOnly}
							{m["code.start.connectors_only"]({
								status: statusOf(device, computer.reachable),
							})}
						{:else}
							{#if !computer.cloudEnv}
								{statusOf(device, computer.reachable)}
							{/if}
							{#if device.credentialState === "expired"}
								<span class="{s.PILL} {s.PILL_TONES.bad}" title={m["code.nav.credential_title"]()}>
									{m["code.nav.credential_expired"]()}
								</span>
							{/if}
						{/if}
					</span>
					<RowMenu
						open={menuOpenId === device.id}
						onOpenChange={(open) => setMenuOpen(device.id, open)}
						label={m["code.nav.machine_settings"]()}
						triggerClass={ICON}
						iconClass="size-4"
					>
						<DeviceMenuItems
							{device}
							connectorsOnly={computer.connectorsOnly}
							onrequest={(request) => (deviceRequest = request)}
							oncloudpanel={(panel) => (cloudPanel = panel)}
						/>
					</RowMenu>
				</div>
				{#if computer.cloudEnv}
					<CloudEnvironmentStatus env={computer.cloudEnv} indent="ml-4" />
					{#if cloudPanel?.id === computer.cloudEnv.id}
						<CloudEnvironmentPanels
							env={computer.cloudEnv}
							kind={cloudPanel.kind}
							onclose={() => (cloudPanel = null)}
						/>
					{/if}
				{/if}
				{#if !computer.connectorsOnly && !computer.revoked}
					{#if computer.cloudEnv}
						<CloudEnvironmentUpdate
							env={computer.cloudEnv}
							agentVersion={device.agentVersion}
							indent="mt-1.5"
						/>
					{:else if !device.cloudEnvironmentId}
						<!-- A cloud environment not read yet never gets the install-it-yourself card. -->
						<DeviceUpgrade {device} origin={publicConfig.origin} indent="mt-1.5" />
					{/if}
				{/if}
				{#if readFailed && !unreachable}
					<!-- The last read failed: any rows below are the last good ones. -->
					<p class="mt-1 text-xs text-ink-faint" data-testid="computer-read-failed">
						{m["code.start.unreachable"]()}
					</p>
				{/if}
				{#if !computer.connectorsOnly && !computer.revoked && ownModelsOff(device)}
					<!-- Paired to keep its own providers, which the administrator's switch holds back (ADR 0180). -->
					<p class="mt-1.5 text-xs text-warn" data-testid="computer-own-models-off">
						{m["code.agents.own_models_off"]()}
						{#if page.data.gatewayIsAdmin === true}
							<a class="underline" href="{base}/admin/agents#own-models"
								>{m["code.agents.own_models_allow"]()}</a
							>
						{/if}
					</p>
				{/if}
				{#if computer.reachable && !computer.connectorsOnly && !computer.revoked && device.machine?.capabilities?.agents}
					<ComputerAgents
						{device}
						revision={dialogsClosed}
						onrequest={(request) => (deviceRequest = request)}
					/>
				{/if}
				{#if computer.connectorsOnly || computer.revoked}
					<!-- One line: it has no workspaces or sessions to show. -->
				{:else if computer.workspaces.length > 0}
					<div
						class="mt-1.5 divide-y divide-line rounded-lg border border-line bg-surface {dimmed}"
						data-testid="computer-workspaces"
					>
						{#each computer.workspaces as { workspace, sessions, shown } (workspace.id)}
							{@const label = workspaceLabel(workspace)}
							{@const wsMenu = `${device.id}:${workspace.id}`}
							<div class="px-2.5 py-2" data-testid="computer-workspace">
								<div class="flex min-h-8 min-w-0 items-center gap-2 px-2">
									<LucideFolder class="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
									<a
										href={workspaceHref(device.id, workspace.id)}
										class="min-w-0 truncate text-sm font-medium text-ink no-underline hover:underline"
										title={workspace.path || workspace.name}>{label}</a
									>
									{#if workspace.branch}
										<span class="flex min-w-0 items-center gap-1 text-xs text-ink-faint">
											<LucideGitBranch class="size-3 shrink-0" aria-hidden="true" />
											<span class="truncate">{workspace.branch}</span>
										</span>
									{/if}
									<span class="flex-1"></span>
									{#if computer.reachable && !readFailed}
										<button
											type="button"
											class={ICON}
											aria-label={m["code.start.new_session_in"]({ name: label })}
											title={m["code.start.new_session_in"]({ name: label })}
											onclick={() => (workspaceRequest = { kind: "session", device, workspace })}
										>
											<LucideSquareTerminal class="size-4" />
										</button>
										<RowMenu
											open={menuOpenId === wsMenu}
											onOpenChange={(open) => setMenuOpen(wsMenu, open)}
											label={m["code.nav.workspace_actions"]()}
											triggerClass={ICON}
											iconClass="size-4"
										>
											<WorkspaceMenuItems
												{device}
												{workspace}
												onrequest={(request) => (workspaceRequest = request)}
											/>
										</RowMenu>
									{/if}
								</div>
								{#each shown as session (session.id)}
									{@const mark = markOfSession(device.id, session.id)}
									{@const age = formatCompactAge(session.updatedAt, now)}
									{@const menuId = sessionMenuId("workspace", device.id, session.id)}
									<!-- The menu's button is beside the link, not inside it. -->
									<div class={SESSION_ROW} use:longPress={() => (menuOpenId = menuId)}>
										<a
											href={sessionHref(device.id, session)}
											class={SESSION_LINK}
											data-testid="computer-session"
										>
											<span class="min-w-0 flex-1 truncate">{titleOf(session, workspace)}</span>
											{#if (device.backends?.length ?? 0) > 1}
												<span class="shrink-0 text-xs text-ink-faint max-sm:hidden"
													>{engineLabel(session.provider)}</span
												>
											{/if}
											{#if mark}
												<SessionMark {mark} />
											{:else if age}
												<time
													class="shrink-0 text-xs text-ink-faint tabular-nums"
													datetime={new Date(session.updatedAt).toISOString()}>{age}</time
												>
											{/if}
										</a>
										{@render sessionMenu(menuId, device, session)}
									</div>
								{/each}
								{#if sessions.length > shown.length}
									<a
										href={workspaceHref(device.id, workspace.id)}
										class="flex min-h-7 items-center pl-8 text-xs text-ink-faint no-underline hover:text-ink hover:underline max-sm:min-h-11"
										>{m["code.start.all_sessions"]({ count: sessions.length })}</a
									>
								{/if}
							</div>
						{/each}
					</div>
				{:else if computer.reachable && !computer.tree}
					<SkeletonBusy label={m["code.panel.loading"]()} class="mt-1.5">
						<SkeletonRows count={2} rowHeight="2rem" />
					</SkeletonBusy>
				{:else if computer.reachable && computer.tree && !readFailed}
					<button
						type="button"
						class="mt-1 flex min-h-8 items-center gap-1.5 text-xs text-ink-faint hover:text-ink max-sm:min-h-11"
						onclick={() => (deviceRequest = { kind: "workspace", device })}
					>
						<LucidePlus class="size-3.5" />
						{m["code.nav.add_workspace"]()}
					</button>
				{/if}
			</section>
		{/each}

		<!-- On a wider screen the Agents panel is beside this; on a phone it is in the drawer. -->
		<button type="button" class="{s.SECONDARY} self-center md:hidden" onclick={onopenpanel}>
			<LucideCodeXml class="size-4" />
			{m["code.panel.open_agents"]()}
		</button>
	</div>
</div>

{#if newOpen}
	<NewAgentSession onclose={() => (newOpen = false)} />
{/if}

{#if pairing}
	<PairDeviceDialog
		onclose={() => (pairing = false)}
		onpaired={(device) => {
			pairing = false;
			void refreshCodeDevices();
			void loadDeviceTree(device.id, { force: true });
		}}
	/>
{/if}

{#if workspaceRequest}
	<WorkspaceDialogs request={workspaceRequest} onclose={() => (workspaceRequest = null)} />
{/if}
<SessionDialogs request={sessionRequest} onclose={() => (sessionRequest = null)} />
<DeviceDialogs
	request={deviceRequest}
	onclose={() => {
		deviceRequest = null;
		dialogsClosed += 1;
	}}
/>
