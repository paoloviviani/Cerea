<!-- What the followed session's pane holds: the agent view, or why there is none. -->
<script lang="ts">
	import { onMount } from "svelte";
	import { page } from "$app/state";
	import { m } from "#lib/paraglide/messages.js";
	import type { AgentSessionPaneRef } from "#lib/stores/sidePane.svelte.ts";
	import AgentView from "#lib/components/code/AgentView.svelte";
	import CodeReauthCard from "#lib/components/code/CodeReauthCard.svelte";
	import { loadCodeStatus } from "#lib/codeApi.ts";
	import { codeDeviceList, useCodeDevicePoll } from "#lib/stores/codeDeviceList.svelte.ts";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
	import {
		codeTreeCache,
		loadDeviceTree,
		useCodeTreePoll,
	} from "#lib/stores/codeTreeCache.svelte.ts";
	import { agentSessionRemovals, removalKey } from "#lib/stores/agentSessionRemovals.svelte.ts";
	import { agentSessionGone } from "#lib/utils/agentSessionState.ts";
	import { claimSessions } from "#lib/stores/codeNeedsYou.svelte.ts";
	import { isAnsweredInPanel } from "#lib/stores/codeAsks.svelte.ts";

	let { session }: { session: AgentSessionPaneRef } = $props();

	let live = $derived(page.data.codeAgentsEnabled === true);
	let device = $derived(codeDeviceList.devices.find((d) => d.id === session.deviceId));
	let computerRemoved = $derived(
		!device && !codeDeviceList.loading && codeDeviceList.fetchedAt > 0
	);
	/** Only a list read after the pane opened can say the session is gone. */
	const openedAt = Date.now();
	let removal = $derived(
		agentSessionRemovals[removalKey(session.deviceId, session.sessionId)] ??
			(agentSessionGone(
				device,
				codeTreeCache.trees[session.deviceId],
				codeTreeCache.fetchedAt[session.deviceId],
				session.sessionId,
				openedAt
			)
				? "gone"
				: undefined)
	);
	const REMOVED = {
		archived: m["chat.agent_session.panel_archived"],
		deleted: m["chat.agent_session.panel_deleted"],
		gone: m["chat.agent_session.panel_gone"],
	};

	// While this panel holds the session's history, its asks and its subagents' (by rootId) are answered
	// here: the app-wide bar leaves them out, also for a session that is none of the chat's.
	let answering = $derived(isAnsweredInPanel(session.deviceId, session.sessionId));
	$effect(() => {
		if (answering) return claimSessions([session]);
	});

	onMount(() => {
		if (!live) return;
		void loadCodeStatus();
		const stopPoll = useCodeDevicePoll();
		const stopTree = useCodeTreePoll(() =>
			!codeReauth.required && device?.online ? [session.deviceId] : []
		);
		return () => {
			stopPoll();
			stopTree();
		};
	});
	// Ask the computer once it is known to be online, so the list can confirm the session.
	let asked = false;
	$effect(() => {
		if (!live || codeReauth.required || !device?.online || asked) return;
		asked = true;
		void loadDeviceTree(session.deviceId);
	});
</script>

{#snippet note(text: string)}
	<p class="p-6 text-center text-sm text-ink-muted" data-testid="agent-session-pane-note">
		{text}
	</p>
{/snippet}

<!-- `translate-x-0` keeps the transcript's fixed jump buttons inside the pane, and `isolate`
     its own layers: the column scrolls here, never the chat behind. -->
<div
	class="relative isolate flex min-h-0 flex-1 translate-x-0 flex-col overflow-hidden bg-page"
	data-testid="agent-session-pane"
>
	{#if !live}
		{@render note(m["chat.agent_session.panel_no_access"]())}
	{:else if codeReauth.required}
		<div class="p-4"><CodeReauthCard /></div>
	{:else if computerRemoved}
		{@render note(m["chat.agent_session.panel_computer_removed"]())}
	{:else if removal}
		{@render note(REMOVED[removal]())}
	{:else if !codeReauth.checked || !device}
		{@render note(m["chat.agent_session.state_checking"]())}
	{:else}
		<AgentView
			embedded
			deviceId={session.deviceId}
			agentId={session.sessionId}
			workspaceId={session.workspaceId}
		/>
	{/if}
</div>
