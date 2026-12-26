<!--
	One thin line above the message box while sessions of this chat wait for the user: the
	card that answers may be scrolled away, or in a long chat not drawn. Its button opens the
	session in the side panel. The session already shown there is left out. A session that one of
	the chat's sessions spawned counts as the chat's (the nearest linked one, as the sidebar files
	it): it has no card here, so this line is its way, and the app-wide Needs-you bar leaves it out.
	A session the chat only sent a message to is listed itself, but what that one spawned is not
	the chat's.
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
	import { codeTreeCache } from "#lib/stores/codeTreeCache.svelte.ts";
	import { chatOfChain, spawnChain } from "#lib/utils/sessionMark.ts";
	import { sessionChats } from "#lib/stores/codeSessionChats.svelte.ts";
	import { claimSessions } from "#lib/stores/codeNeedsYou.svelte.ts";

	/** The sessions this chat started or prompted; `started` marks the ones it started. */
	let { sessions }: { sessions: (AgentSessionPaneRef & { started: boolean })[] } = $props();

	/** The chat's sessions, and the sessions they spawned that are asking for something. */
	let spawnedAsking = $derived.by(() => {
		const keyOf = (s: { deviceId: string; sessionId: string }) => `${s.deviceId}:${s.sessionId}`;
		const mine = new Set(sessions.map(keyOf));
		const started = new Set(sessions.filter((s) => s.started).map(keyOf));
		const spawned = new Map<string, AgentSessionPaneRef>();
		for (const ask of codeAsks.items) {
			const sessionId = ask.rootId ?? ask.sessionId;
			const agents = codeTreeCache.trees[ask.deviceId]?.agents ?? [];
			const chain = spawnChain(ask.deviceId, sessionId, agents);
			const [own] = chain;
			// A session this chat started is this chat's while no link says otherwise.
			const chat = chatOfChain(
				chain,
				(key) => sessionChats.links[key] ?? (started.has(key) ? page.params.id : undefined)
			);
			if (mine.has(own) || chat !== page.params.id) continue;
			const session = agents.find((a) => a.id === sessionId);
			spawned.set(own, {
				deviceId: ask.deviceId,
				workspaceId: session?.workspaceId ?? ask.workspaceId,
				sessionId,
				title: session?.title || ask.sessionTitle,
			});
		}
		return [...spawned.values()];
	});
	let candidates = $derived([...sessions, ...spawnedAsking]);

	// Offered here, so not in the app-wide bar too. The chat claims its own sessions itself.
	$effect(() => {
		if (spawnedAsking.length > 0) return claimSessions(spawnedAsking);
	});

	let waiting = $derived(
		candidates.flatMap((session) => {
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

	/** The chat only sent it a message: the mark on the chat's row is never for it. */
	const isMessaged = (ref: AgentSessionPaneRef) =>
		sessions.some(
			(s) => !s.started && s.deviceId === ref.deviceId && s.sessionId === ref.sessionId
		);

	// The chat was opened from a sidebar row marked "Needs you": open what "Answer" opens, once,
	// as soon as the ask is here. A timer's turn later, after what the change of chat resets.
	$effect(() => {
		if (revealAsk.conversationId === null || revealAsk.conversationId !== page.params.id) return;
		// The waiting session is in the side panel already: there is nothing to open, and closing
		// the panel later must not open it again.
		const inPanel = candidates.some(
			(s) =>
				!isMessaged(s) &&
				sidePane.showsAgentSession(s.deviceId, s.sessionId) &&
				codeAsks.items.some((a) => isAskOf(a, s.deviceId, s.sessionId))
		);
		if (inPanel) {
			untrack(() => cancelReveal());
			return;
		}
		const first = waiting.find((w) => !isMessaged(w));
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
