<!--
	A coding-agent session followed beside the chat that started or prompted it: the agent
	view itself (`AgentView`, embedded), in the chat's side pane. What cannot be shown says so
	here: a stale sign-in, a computer no longer paired, a session deleted, archived or gone.
	An offline computer is the agent view's own banner.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import { inboxAgentHref } from "#lib/utils/codeInboxCards.ts";
	import SidePane from "./SidePane.svelte";
	import AgentSessionPaneBody from "./AgentSessionPaneBody.svelte";
	import LucideExternalLink from "~icons/lucide/external-link";

	let shown = $derived(sidePane.open && sidePane.view === "agentSession");
	let session = $derived(shown ? sidePane.agentSession : null);
</script>

{#if session}
	{#key `${session.deviceId}:${session.sessionId}`}
		<SidePane label={m["chat.agent_session.panel_label"]()} title={session.title}>
			{#snippet actions()}
				<a
					class="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs text-ink-muted hover:bg-hover hover:text-ink"
					href={inboxAgentHref(session.deviceId, session.workspaceId, session.sessionId)}
					aria-label={m["chat.agent_session.open_label"]({ title: session.title })}
					data-testid="agent-session-pane-open"
				>
					<LucideExternalLink class="size-3.5" aria-hidden="true" />
					{m["chat.agent_session.open"]()}
				</a>
			{/snippet}
			{#snippet children()}
				<AgentSessionPaneBody {session} />
			{/snippet}
		</SidePane>
	{/key}
{/if}
