<!--
	The card a conversation keeps for a coding-agent session its turn started or
	prompted (ADR 0106 §4). It renders from the stored update alone (title,
	"machine › workspace", the ids), so it survives a reload and shows with no
	machine at all; the live state comes from the /code data the client already
	keeps (`codeDeviceList` for the machine, `codeTreeCache` for its sessions) —
	no endpoint of its own.

	- A stale sign-in shows the compact sign-in card instead of the state: the
	  /code endpoints refuse everything else, and the panel drops what it held.
	- An offline machine shows one plain line.
	- In the chat that holds it, the newest card of a session answers its approvals and
	  questions (`CodeAskCard`, the reads shared through `codeAsks`) and follows it in the
	  side panel; for an ask the panel showing that session has received, the card says to
	  answer there.
	- Without /code for this user (`codeAgentsEnabled`) the card is the record
	  only: no state, no link to a page that would 404.
-->
<script lang="ts">
	import { onMount, untrack } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { page } from "$app/state";
	import { m } from "#lib/paraglide/messages.js";
	import { WAKE_MAX_PER_HOUR } from "#lib/types/AgentWake.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import CodeReauthCard from "#lib/components/code/CodeReauthCard.svelte";
	import { loadCodeStatus } from "#lib/codeApi.ts";
	import { codeDeviceList, useCodeDevicePoll } from "#lib/stores/codeDeviceList.svelte.ts";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
	import {
		codeTreeCache,
		isCodeTreeFresh,
		loadDeviceTree,
		useCodeTreePoll,
	} from "#lib/stores/codeTreeCache.svelte.ts";
	import {
		agentSessionRemovals,
		markAgentSessionRemoved,
		removalKey,
	} from "#lib/stores/agentSessionRemovals.svelte.ts";
	import {
		agentSessionGone,
		agentSessionState,
		type AgentSessionState,
	} from "#lib/utils/agentSessionState.ts";
	import type { MessageAgentSessionUpdate } from "#lib/types/MessageUpdate.ts";
	import LucideCodeXml from "~icons/lucide/code-xml";
	import LucideCircleHelp from "~icons/lucide/circle-help";
	import LucideRefreshCw from "~icons/lucide/refresh-cw";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideExternalLink from "~icons/lucide/external-link";
	import LucidePanelRight from "~icons/lucide/panel-right";
	import CodeAskCard from "#lib/components/code/CodeAskCard.svelte";
	import {
		codeAsks,
		isAskOf,
		isAnsweredInPanel,
		useCodeAsks,
	} from "#lib/stores/codeAsks.svelte.ts";
	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import { getAgentSessionChat } from "#lib/utils/agentSessionChat.ts";

	interface Props {
		update: MessageAgentSessionUpdate;
	}

	let { update }: Props = $props();

	let live = $derived(page.data.codeAgentsEnabled === true);
	let device = $derived(codeDeviceList.devices.find((d) => d.id === update.deviceId));
	let tree = $derived(codeTreeCache.trees[update.deviceId]);
	type State = AgentSessionState;
	/** Deleted by the chat (this card says so), or archived or deleted from the chat's side pane in
	 * this browser. */
	let storedRemoval = $derived(
		update.action === "deleted"
			? "deleted"
			: agentSessionRemovals[removalKey(update.deviceId, update.sessionId)]
	);
	// The chat's earlier cards of the session read it from here, also after a reload.
	$effect(() => {
		if (update.action === "deleted") {
			markAgentSessionRemoved(update.deviceId, update.sessionId, "deleted");
		}
	});
	/** A list of this computer's sessions read after the card appeared, with this session in none of
	 * it: removed from /code or elsewhere. */
	const shownAt = Date.now();
	let gone = $derived(
		agentSessionGone(
			device,
			tree,
			codeTreeCache.fetchedAt[update.deviceId],
			update.sessionId,
			shownAt
		)
	);
	let removal = $derived(
		storedRemoval ?? (live && !codeReauth.required && gone ? "gone" : undefined)
	);

	const chat = getAgentSessionChat();
	/** The user's own session, seen from the chat that holds it: it can be followed. */
	let ownHere = $derived(!!chat && live && !codeReauth.required && !!device && !removal);
	/** Only the newest card of a session carries its approvals and questions. */
	let latest = $derived(ownHere && (chat?.isLatest(update) ?? false));
	let asks = $derived(
		latest ? codeAsks.items.filter((a) => isAskOf(a, update.deviceId, update.sessionId)) : []
	);
	let following = $derived(sidePane.showsAgentSession(update.deviceId, update.sessionId));
	/** Only a panel that has received an ask answers it; the rest keep their buttons here. */
	let cardAsks = $derived(
		following
			? asks.filter((a) => !isAnsweredInPanel(update.deviceId, update.sessionId, a.request.id))
			: asks
	);
	$effect(() => {
		if (latest) return untrack(useCodeAsks);
	});

	/** Pressed again, the button closes the panel it opened. */
	function follow() {
		if (following) {
			sidePane.close();
			return;
		}
		sidePane.openAgentSession({
			deviceId: update.deviceId,
			workspaceId: update.workspaceId,
			sessionId: update.sessionId,
			title: update.title,
		});
	}

	let state = $derived<State>(
		asks.length > 0
			? "needs-you"
			: agentSessionState(device, tree, update.sessionId, codeDeviceList.loading)
	);

	const TONES: Record<State, keyof typeof s.PILL_TONES> = {
		checking: "neutral",
		offline: "neutral",
		missing: "neutral",
		"needs-you": "warn",
		working: "busy",
		error: "bad",
		idle: "neutral",
	};
	const LABELS: Record<State, () => string> = {
		checking: m["chat.agent_session.state_checking"],
		offline: m["chat.agent_session.state_offline"],
		missing: m["chat.agent_session.state_missing"],
		"needs-you": m["chat.agent_session.state_needs_you"],
		working: m["chat.agent_session.state_working"],
		error: m["chat.agent_session.state_error"],
		idle: m["chat.agent_session.state_idle"],
	};

	let href = $derived(
		`${base}/code?device=${encodeURIComponent(update.deviceId)}&ws=${encodeURIComponent(update.workspaceId)}&agent=${encodeURIComponent(update.sessionId)}`
	);
	let title = $derived(update.title);
	let route = $derived(
		(update.action === "started"
			? m["chat.agent_session.route_started"]
			: update.action === "ended"
				? m["chat.agent_session.route_ended"]
				: update.action === "deleted"
					? m["chat.agent_session.route_deleted"]
					: m["chat.agent_session.route_prompted"])({
			device: update.labels.device,
			workspace: update.labels.workspace,
		})
	);

	// Live data: the machine list (the shared, ref-counted poll, so many cards
	// cost one interval), then this machine's sessions once it is known to be
	// online, then a re-read while the session is moving. An offline machine is
	// never asked.
	function read() {
		if (!live || codeReauth.required || !device?.online || update.action === "deleted") return;
		if (!isCodeTreeFresh(update.deviceId)) void loadDeviceTree(update.deviceId);
	}
	onMount(() => {
		if (!live) return;
		void loadCodeStatus();
		const stopPoll = useCodeDevicePoll();
		// The shared tree poll: a card only asks for its machine while its session
		// is moving, and every card of the chat shares the one request.
		const stopRead = useCodeTreePoll(() =>
			live &&
			!codeReauth.required &&
			device?.online &&
			(state === "working" || state === "needs-you")
				? [update.deviceId]
				: []
		);
		return () => {
			stopPoll();
			stopRead();
		};
	});
	// First read, and the machine coming online after the card mounted.
	$effect(() => {
		if (device?.online) read();
	});
</script>

<section
	class="{s.card(false)} my-1.5 max-w-xl min-w-0 px-3.5 py-3"
	aria-label={m["chat.agent_session.label"]({ title })}
	data-testid="agent-session-card"
	data-action={update.action}
	data-state={live && !codeReauth.required ? state : undefined}
>
	<div class="flex min-w-0 flex-wrap items-start gap-x-2.5 gap-y-2">
		<div class="flex min-w-0 flex-1 basis-52 items-start gap-2.5">
			<LucideCodeXml class="mt-0.5 size-4 shrink-0 text-ink-faint" aria-hidden="true" />
			<div class="min-w-0 flex-1">
				<p class="line-clamp-2 text-sm font-semibold break-words text-ink" {title}>
					{title}
				</p>
				<p class="text-xs break-words text-ink-muted" data-testid="agent-session-route">
					{route}
				</p>
			</div>
		</div>
		{#if removal}
			<span class="{s.PILL} {s.PILL_TONES.neutral}" data-testid="agent-session-removed">
				{removal === "deleted"
					? m["chat.agent_session.state_deleted"]()
					: removal === "gone"
						? m["chat.agent_session.state_missing"]()
						: m["chat.agent_session.state_archived"]()}
			</span>
		{:else if live && !codeReauth.required}
			<span
				class="{s.PILL} {s.PILL_TONES[TONES[state]]}"
				role="status"
				data-testid="agent-session-state"
			>
				{#if state === "working"}
					<LucideRefreshCw class="size-3.5 animate-spin" aria-hidden="true" />
				{:else if state === "needs-you"}
					<LucideCircleHelp class="size-3.5" aria-hidden="true" />
				{:else if state === "error"}
					<LucideTriangleAlert class="size-3.5" aria-hidden="true" />
				{:else}
					<span
						class="size-1.5 rounded-full {state === 'idle' ? 'bg-ok' : 'bg-ink-faint'} ml-0.5"
						aria-hidden="true"
					></span>
				{/if}
				{LABELS[state]()}
			</span>
		{/if}
	</div>

	{#if removal}
		<!-- Gone from /code: nothing to open. -->
	{:else if live && codeReauth.required}
		<div class="mt-2">
			<CodeReauthCard compact />
		</div>
	{:else if live && state === "offline"}
		<p class="mt-2 text-xs text-ink-muted" data-testid="agent-session-offline">
			{m["chat.agent_session.offline_line"]({ device: update.labels.device })}
		</p>
	{/if}

	{#if update.wake}
		<p class="mt-2 text-xs text-ink-muted" data-testid="agent-session-wake" data-wake={update.wake}>
			{update.wake === "needs-access"
				? m["chat.agent_session.wake_needs_access"]()
				: m["chat.agent_session.wake_paused"]({ count: WAKE_MAX_PER_HOUR })}
		</p>
		{#if update.wake === "needs-access"}
			<a
				href="{base}/login?next={encodeURIComponent(`${page.url.pathname}${page.url.search}`)}"
				class="{s.CARD_ACTION} mt-1.5 w-fit"
				data-testid="agent-session-wake-sign-in"
			>
				{m["chat.agent_session.wake_needs_access_action"]()}
			</a>
		{/if}
	{/if}

	{#if cardAsks.length < asks.length}
		<p class="mt-2 text-xs text-ink-muted" data-testid="agent-session-in-panel">
			{m["chat.agent_session.answer_in_panel"]()}
		</p>
	{/if}
	{#each cardAsks as ask (ask.key)}
		<div class="mt-3 border-t border-line-quiet pt-3" data-testid="agent-session-ask">
			{#if ask.sessionId !== update.sessionId}
				<p class="mb-1.5 truncate text-xs text-ink-muted" title={ask.sessionTitle}>
					{ask.sessionTitle}
				</p>
			{/if}
			<CodeAskCard item={ask} flat />
		</div>
	{/each}

	{#if live && !codeReauth.required && !removal}
		<div class="mt-2.5 flex flex-wrap items-center gap-2">
			{#if ownHere}
				<button
					type="button"
					class="{s.CARD_ACTION} w-fit border-accent! text-accent!"
					aria-label={following
						? m["chat.agent_session.unfollow_label"]({ title })
						: m["chat.agent_session.follow_label"]({ title })}
					data-testid="agent-session-follow"
					onclick={follow}
				>
					<LucidePanelRight class="size-3.5" aria-hidden="true" />
					{following ? m["chat.agent_session.unfollow"]() : m["chat.agent_session.follow"]()}
				</button>
			{/if}
			<a
				{href}
				class={s.CARD_ACTION + " w-fit"}
				aria-label={m["chat.agent_session.open_label"]({ title })}
			>
				<LucideExternalLink class="size-3.5" aria-hidden="true" />
				{m["chat.agent_session.open"]()}
			</a>
		</div>
	{/if}
</section>
