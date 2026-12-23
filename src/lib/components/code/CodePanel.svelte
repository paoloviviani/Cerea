<!--
	The agent screen: one coding session, opened the way a chat is.

	The sidebar's Agents panel (the switch at the foot of the chat list)
	owns devices, workspaces and every mutating action; this pane only
	**shows** what the address names — `?device=&ws=&agent=`. On a phone
	that is the whole screen under the top bar, exactly like a
	conversation; on a desktop it fills the pane beside the rail. There is
	deliberately no page header: the agent's own header and the mobile top
	bar carry the title.

	A new address remounts ({#key}), so both tabs fetch fresh and never see
	a stale agent. h-full and min-h-0 bind this frame to the row the root
	layout gives it; the page scrolls in its own panes under pinned bars.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { onMount } from "svelte";
	import { page } from "$app/state";
	import { goto } from "$app/navigation";
	import { base } from "#lib/utils/base.ts";
	import { browser } from "$app/env";
	import LucideCodeXml from "~icons/lucide/code-xml";
	import LucideLaptop from "~icons/lucide/laptop";
	import AgentView from "./AgentView.svelte";
	import AgentsStart from "./AgentsStart.svelte";
	import WorkspaceScreen from "./WorkspaceScreen.svelte";
	import NeedsYouInbox from "./NeedsYouInbox.svelte";
	import CodeReauthCard from "./CodeReauthCard.svelte";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
	import { loadCodeStatus } from "#lib/codeApi.ts";
	import { codeNav } from "#lib/stores/codeNav.svelte.ts";
	import { codeDeviceList, useCodeDevicePoll } from "#lib/stores/codeDeviceList.svelte.ts";
	import { openMobileNav } from "#lib/components/MobileNav.svelte";
	import * as s from "#lib/components/overlay/styles.ts";
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonCard from "#lib/components/skeleton/SkeletonCard.svelte";

	interface Props {
		/** The deployment flag. The route 404s without it; this is the backstop message. */
		enabled: boolean;
	}

	let { enabled }: Props = $props();

	// The address is the selection; `ws` rides along so the sidebar can
	// highlight the workspace the session belongs to, and the agent screen
	// can name the workspace in its strip without guessing.
	const selectedDeviceId = $derived(page.url.searchParams.get("device") ?? undefined);
	const selectedAgentId = $derived(page.url.searchParams.get("agent") ?? undefined);
	const selectedWorkspaceId = $derived(page.url.searchParams.get("ws") ?? undefined);
	// One placeholder for the whole pane: the sign-in probe, then the machine list, are one wait
	// to the user, so the pane goes from placeholder to its screen in a single step.
	const paneLoading = $derived(
		enabled &&
			(!codeReauth.checked ||
				(!codeReauth.required && !(selectedAgentId && selectedDeviceId) && codeDeviceList.loading))
	);
	const sk = delayedLoading(() => paneLoading);
	const selected = $derived(codeDeviceList.devices.find((d) => d.id === selectedDeviceId));
	// The machine the address names is no longer in a list that has been read (a cloud environment
	// was deleted, a computer removed in another tab): its chat has nothing to talk to. The pane
	// shows the empty state and the address leaves it (C239), instead of a live-looking composer.
	const deviceGone = $derived(
		!!selectedDeviceId &&
			codeReauth.checked &&
			!codeReauth.required &&
			!codeDeviceList.loading &&
			codeDeviceList.fetchedAt > 0 &&
			!selected
	);
	$effect(() => {
		if (deviceGone) void goto(`${base}/code`, { replace: true, reset: false });
	});

	// The device list is the shared poll `CodeNavTree` already runs
	// (`codeDeviceList.svelte.ts`, X4) — this pane used to run its own
	// identical 8s poll alongside it. Credential health rides with the
	// device row itself now (`credentialState`, kept live by every `hello`
	// and `credential` frame the machine sends — see `machines.ts`), so
	// there is no separate enrollment probe to run here either: the row IS
	// the answer, refreshed on the same cadence.
	// Ask first: while the sign-in is stale the server refuses everything but
	// `/status`, so nothing below may fire until it has answered.
	onMount(() => void loadCodeStatus());
	// The shared device poll runs only while the sign-in is known to be fresh;
	// the moment it is found stale the effect's cleanup stops it.
	$effect(() => {
		if (codeReauth.checked && !codeReauth.required) return useCodeDevicePoll({ fast: true });
	});

	/** The empty panes point at the Agents panel, which is where pairing
	 * and every other action now live. On a phone that means opening the
	 * drawer with the panel switched. */
	function openAgentsPanel() {
		codeNav.view = "agents";
		if (browser && window.innerWidth < 768) openMobileNav();
	}
</script>

<!-- pointer-events-none: the agent screen nests the message column, which
     paints at z-[-1] (ChatMessageColumn's own contract) — any
     pointer-enabled wrapper above it intercepts clicks meant for the
     composer. Every branch here re-enables pointer events itself, the
     ChatWindow contract (its own tree does the same above the column). -->
<div class="pointer-events-none flex h-full min-h-0 flex-col overflow-hidden">
	{#if enabled && codeReauth.checked && !codeReauth.required}
		<!-- The Needs-you inbox: pending approvals/questions across machines,
		     answerable inline with the agent card's own cards, deep-linked to
		     each ask's session. Renders nothing when nothing is waiting. -->
		<NeedsYouInbox publish scroll />
	{/if}
	{#if !enabled}
		<div class="pointer-events-auto {s.EMPTY}">
			<LucideCodeXml class={s.EMPTY_ICON} />
			<p class={s.EMPTY_TITLE}>{m["code.panel.disabled_title"]()}</p>
			<p class={s.EMPTY_DETAIL}>{m["code.panel.disabled_detail"]()}</p>
		</div>
	{:else if sk.visible}
		<div class="pointer-events-auto p-6">
			<SkeletonBusy label={m["code.panel.loading"]()} class="mx-auto flex max-w-2xl flex-col gap-4">
				<SkeletonCard count={3} />
			</SkeletonBusy>
		</div>
	{:else if !codeReauth.checked}
		<!-- inside the delay: nothing yet -->
	{:else if codeReauth.required}
		<CodeReauthCard />
	{:else}
		{#key `${selectedDeviceId ?? ""}:${selectedWorkspaceId ?? ""}:${selectedAgentId ?? ""}`}
			{#if selectedAgentId && selectedDeviceId && !deviceGone}
				<AgentView
					deviceId={selectedDeviceId}
					agentId={selectedAgentId}
					workspaceId={selectedWorkspaceId}
				/>
			{:else if codeDeviceList.loading && !deviceGone}
				<!-- inside the delay: nothing yet -->
			{:else if selected?.status === "pending"}
				<div class="pointer-events-auto scrollbar-custom min-h-0 flex-1 overflow-y-auto p-6">
					<div class={s.EMBEDDED}>
						<div class="p-6">
							<div class={s.HEADER}>
								<h2 class={s.TITLE}>{selected.name}</h2>
								<p class={s.SUBTITLE}>
									{m["code.panel.pending"]()}
								</p>
							</div>
						</div>
					</div>
				</div>
			{:else if selectedDeviceId && selectedWorkspaceId && selected?.status === "paired"}
				<!-- A workspace with no session open: New session, its sessions, and
				     its Terminal and Files (no session needed). -->
				<WorkspaceScreen deviceId={selectedDeviceId} workspaceId={selectedWorkspaceId} />
			{:else if codeDeviceList.devices.length > 0}
				<AgentsStart onopenpanel={openAgentsPanel} />
			{:else}
				<!-- The empty state is deliberately small and generously
				     surrounded: a faint dashed box adrift in the pane reads as
				     "nothing here yet", while a full-width panel would read as
				     a surface to work in. Local classes, not `s.EMPTY` — the
				     shared constants size for settings pages, not this pane. -->
				<div
					class="pointer-events-auto scrollbar-custom flex min-h-0 flex-1 overflow-y-auto p-8 sm:p-24"
				>
					<div class="m-auto flex w-full max-w-xs flex-col items-center px-4 py-10 text-center">
						<LucideLaptop class="mb-4 size-8 text-ink-faint" />
						<p class="mb-1 text-sm font-medium text-ink">{m["code.panel.no_devices"]()}</p>
						<p class="mb-5 text-sm text-ink-muted">{m["code.panel.pair_prompt"]()}</p>
						<!-- On a wider screen the Agents panel is beside this; on a phone it is in the drawer. -->
						<button onclick={openAgentsPanel} class="{s.PRIMARY} md:hidden">
							<LucideCodeXml class="size-4" />
							{m["code.panel.open_agents"]()}
						</button>
					</div>
				</div>
			{/if}
		{/key}
	{/if}
</div>
