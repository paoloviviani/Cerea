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
	import { agentDisplayTitle } from "#lib/utils/codeAgentTitle.ts";
	import { codeTreeCache } from "#lib/stores/codeTreeCache.svelte.ts";
	import SidePane from "./SidePane.svelte";
	import AgentSessionPaneBody from "./AgentSessionPaneBody.svelte";
	import LucideExternalLink from "~icons/lucide/external-link";

	let shown = $derived(sidePane.open && sidePane.view === "agentSession");
	let session = $derived(shown ? sidePane.agentSession : null);
	/** The session's name as its computer lists it now (a new one is named after it starts), then
	 * the one it was opened with. Never empty: without a title the pane has no header, so no Close. */
	let title = $derived.by(() => {
		if (!session) return "";
		const tree = codeTreeCache.trees[session.deviceId];
		const agent = tree?.agents.find((a) => a.id === session.sessionId);
		return agentDisplayTitle(
			agent?.title || session.title,
			tree?.workspaces.find((w) => w.id === session.workspaceId),
			m["chat.agent_session.panel_label"]()
		);
	});
</script>

{#if session}
	{#key `${session.deviceId}:${session.sessionId}`}
		<SidePane label={m["chat.agent_session.panel_label"]()} {title}>
			{#snippet actions()}
				<a
					class="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs text-ink-muted hover:bg-hover hover:text-ink"
					href={inboxAgentHref(session.deviceId, session.workspaceId, session.sessionId)}
					aria-label={m["chat.agent_session.open_label"]({ title })}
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
