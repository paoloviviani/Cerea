<!--
	One thin line above the message box while sessions of this chat wait for the user: the
	card that answers may be scrolled away, or in a long chat not drawn. Its button opens the
	session in the side panel. The session already shown there is left out.
-->
<script lang="ts">
	import { onMount, untrack } from "svelte";
	import { page } from "$app/state";
	import { cancelReveal, revealAsk } from "#lib/stores/revealAsk.svelte.ts";
	import { m } from "#lib/paraglide/messages.js";
	import Rich from "#lib/i18n/Rich.svelte";
	import {
		codeAsks,
		isAskOf,
		isAnsweredInPanel,
		useCodeAsks,
	} from "#lib/stores/codeAsks.svelte.ts";
	import { sidePane, type AgentSessionPaneRef } from "#lib/stores/sidePane.svelte.ts";

	/** The sessions this chat started or prompted. */
	let { sessions }: { sessions: AgentSessionPaneRef[] } = $props();

	let waiting = $derived(
		sessions.flatMap((session) => {
			const shown = sidePane.showsAgentSession(session.deviceId, session.sessionId);
			// An ask is left out only once the panel showing the session has received it.
			const ask = codeAsks.items.find(
				(a) =>
					isAskOf(a, session.deviceId, session.sessionId) &&
					!(shown && isAnsweredInPanel(session.deviceId, session.sessionId, a.request.id))
			);
			return ask ? [{ ...session, title: session.title || ask.sessionTitle }] : [];
		})
	);

	onMount(() => useCodeAsks());

	// The chat was opened from a sidebar row marked "Needs you": open what "Answer" opens, once,
	// as soon as the ask is here. A timer's turn later, after what the change of chat resets.
	$effect(() => {
		if (revealAsk.conversationId === null || revealAsk.conversationId !== page.params.id) return;
		const first = waiting[0];
		if (!first) return;
		const timer = setTimeout(() => {
			if (revealAsk.conversationId !== page.params.id) return;
			untrack(() => {
				cancelReveal();
				sidePane.openAgentSession(first);
			});
		});
		return () => clearTimeout(timer);
	});
</script>

{#snippet t(text: string)}
	<span class="min-w-0 truncate">{text}</span>
{/snippet}

{#if waiting.length > 0}
	<div
		class="mb-2 flex h-9 w-full items-center gap-2 rounded-lg border border-warn/30 bg-warn-subtle pr-1 pl-3 text-sm text-warn"
		role="status"
		data-testid="agent-needs-line"
	>
		<span class="size-2 shrink-0 rounded-full bg-warn" aria-hidden="true"></span>
		<!-- Only the title gives way on a narrow screen; what is asked of the user stays whole.
		     `pre` keeps the space between the two. -->
		<span class="flex min-w-0 flex-1 whitespace-pre">
			{#if waiting.length === 1}
				<Rich
					parts={m["chat.agent_session.needs_line"].parts({ title: waiting[0].title })}
					tags={{ t }}
				/>
			{:else}
				<span class="truncate"
					>{m["chat.agent_session.needs_line_many"]({ count: waiting.length })}</span
				>
			{/if}
		</span>
		<button
			type="button"
			class="h-full shrink-0 rounded-md px-3 text-sm font-semibold hover:underline focus-visible:shadow-focus focus-visible:outline-hidden"
			aria-label={m["chat.agent_session.answer_label"]({ title: waiting[0].title })}
			onclick={() => sidePane.openAgentSession(waiting[0])}
		>
			{m["chat.agent_session.answer"]()}
		</button>
	</div>
{/if}
