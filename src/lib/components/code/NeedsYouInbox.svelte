<!--
	The Needs-you inbox: every pending permission/question across the person's
	paired machines, answerable inline, at the top of /code.

	The reading, the live dismissals and the answers are `codeAsks`, shared with a
	chat's session cards: one poller and one tail stream per session per page. Each
	item draws `CodeAskCard`, the same card the agent transcript uses. The context
	line above each names the device and session and deep-links to that agent card
	(`?device=&ws=&agent=`).

	The bar starts collapsed — one line, "N need you" — and expands on a click
	(the choice is remembered for the browser session). It leaves out the asks
	of the session open in the agent view, and of the sessions of a chat on this
	screen (it claims them, and answers them on its own cards): the same
	question never appears twice.

	The same component serves two places, selected by props:

	- On /code (no props) it is the bar described above.
	- App-wide (`scroll`, `publish`, mounted by `NeedsYouShell` in the app
	  shell on every other page): the same collapsed bar, its list capped in
	  height so an expanded one never pushes the page out of view. It also
	  publishes what is pending (`codeNeedsYou`) so the sidebar can badge the
	  Agents option.

	Asks persist on the machine — there is deliberately no server-side queue
	here, only a read of live state. An unattended run that stalls on an ask
	is expected: the composer's Allow setting is the answer for those, not this
	inbox.
-->
<script lang="ts">
	import { visibleInterval } from "#lib/utils/visibleInterval.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { onMount, untrack } from "svelte";
	import { browser } from "$app/env";
	import { base } from "#lib/utils/base.ts";
	import type { ElicitationRequestPayload } from "#lib/types/McpElicitation.ts";
	import { page } from "$app/state";
	import { clearPending, isClaimed, publishPending } from "#lib/stores/codeNeedsYou.svelte.ts";
	import { codeAsks, useCodeAsks } from "#lib/stores/codeAsks.svelte.ts";
	import { coalesced, feedCovers, subscribeFeed } from "#lib/stores/eventFeed.svelte.ts";
	import LucideChevronDown from "~icons/lucide/chevron-down";
	import LucideExternalLink from "~icons/lucide/external-link";
	import ToolApprovalCard from "#lib/components/chat/ToolApprovalCard.svelte";
	import CodeAskCard from "./CodeAskCard.svelte";
	import { pdfDraft } from "#lib/stores/pdfDraft.svelte.ts";
	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import { inboxAgentHref } from "#lib/utils/codeInboxCards.ts";

	/** A browsing sub-agent waiting on a click (ADR 0116): lives in a chat, not on a machine. */
	interface InboxBrowseItem {
		elicitationId: string;
		conversationId: string;
		conversationTitle: string;
		request: ElicitationRequestPayload;
		expiresAt?: number;
	}

	interface Props {
		/** Publish what is pending for the sidebar badge (one instance per screen). */
		publish?: boolean;
		/** Cap the expanded list's height and scroll inside it. */
		scroll?: boolean;
	}

	let { publish = false, scroll = false }: Props = $props();
	/**
	 * While a PDF is edited in the side pane, the app-wide bar takes no room: coming or
	 * going in the flow, it would move the page under the pen (docs/dev/pdf-viewer.md).
	 * The same element with other classes, so what was open and typed stays.
	 */
	const floating = $derived(scroll && pdfDraft.held !== null);

	const POLL_MS = 8000;

	let browseItems = $state<InboxBrowseItem[]>([]);

	// Collapsed unless the person opened it earlier in this browser session.
	const EXPANDED_KEY = "code.inbox.expanded";
	function readExpanded(): boolean {
		try {
			return globalThis.sessionStorage?.getItem(EXPANDED_KEY) === "1";
		} catch {
			return false;
		}
	}
	let collapsed = $state(untrack(() => !readExpanded()));
	function toggleCollapsed() {
		collapsed = !collapsed;
		try {
			if (collapsed) globalThis.sessionStorage?.removeItem(EXPANDED_KEY);
			else globalThis.sessionStorage?.setItem(EXPANDED_KEY, "1");
		} catch {
			// Storage can be blocked; the bar still works for this page view.
		}
	}

	/** The session open in the agent view, whose asks it already shows inline. */
	const openDeviceId = $derived(page.url.searchParams.get("device"));
	const openAgentId = $derived(page.url.searchParams.get("agent"));
	const listed = $derived(
		codeAsks.items.filter(
			(item) =>
				!(item.deviceId === openDeviceId && item.sessionId === openAgentId) &&
				![item.sessionId, item.rootId].some(
					(sessionId) => sessionId && isClaimed({ deviceId: item.deviceId, sessionId })
				)
		)
	);
	let count = $derived(listed.length + browseItems.length);
	/** Titles two cards share: the card then carries a short session id so they tell apart. */
	const duplicateTitles = $derived.by(() => {
		const seen = new Set<string>();
		const twice = new Set<string>();
		for (const item of listed) {
			if (seen.has(item.sessionTitle)) twice.add(item.sessionTitle);
			seen.add(item.sessionTitle);
		}
		return twice;
	});

	/** The user's pending browse approvals: a read of the chat's own database, no machine needed. */
	let browseAbort: AbortController | null = null;
	/** When the last read that succeeded began; 0 once one has failed. */
	let browseCoveredAt = 0;
	/** A read that takes longer is aborted, so that the next one can start. */
	const BROWSE_READ_MS = 40_000;
	async function readBrowse() {
		// A hidden tab asks nothing; the visibility handler re-reads on return.
		if (browser && document.hidden) return;
		const startedAt = Date.now();
		let ok = false;
		const abort = (browseAbort = new AbortController());
		const timer = setTimeout(() => abort.abort(), BROWSE_READ_MS);
		try {
			const response = await fetch(`${base}/api/v2/browse/approvals`, { signal: abort.signal });
			if (!response.ok) return;
			const body = (await response.json()) as { approvals?: InboxBrowseItem[] };
			if (abort.signal.aborted) return;
			browseItems = body.approvals ?? [];
			ok = true;
		} catch {
			// Unreachable reads as nothing pending; the next tick asks again.
		} finally {
			clearTimeout(timer);
			browseCoveredAt = ok ? startedAt : 0;
		}
	}
	const browse = coalesced(readBrowse);

	$effect(() => {
		if (!publish) return;
		publishPending(codeAsks.items);
	});
	$effect(() => {
		if (!publish) return;
		return clearPending;
	});

	onMount(() => {
		if (!browser) return;
		const release = useCodeAsks();
		void browse.run();
		const offFeed = subscribeFeed(({ kind }) => {
			if (kind === "resync" || kind === "approval") void browse.run();
		});
		const stopPoll = visibleInterval(() => {
			if (!feedCovers(browseCoveredAt) && !browse.busy()) void browse.run();
		}, POLL_MS);
		return () => {
			release();
			offFeed();
			stopPoll();
			browseAbort?.abort();
		};
	});
</script>

{#if browser && codeAsks.loaded && count > 0}
	<!-- Full-width strip pinned above the agent pane: on a phone it is the
	     first thing under the top bar (the whole screen, like a
	     conversation); on a desktop it spans the pane beside the rail. The
	     cards inside are the transcript's own, so both surfaces answer with
	     the same touch targets they already use on an agent card. -->
	<!-- Floating: absolute with no offsets, so it starts where it would have in the flow (top
	     left of the main column). It sits below the chat's own top row (h-14), over the
	     messages and under the side pane (z-20 while editing), and is no wider than the chat
	     beside the pane. -->
	<section
		aria-label={m["code.inbox.label"]()}
		data-testid="needs-you-inbox"
		class="pointer-events-auto shrink-0 border-line bg-surface {floating
			? 'absolute z-[15] mt-14 ml-2 w-96 rounded-xl border shadow-md'
			: 'relative z-10 border-b'}"
		style:max-width={floating
			? sidePane.chatWidth === null
				? "calc(100vw - 1rem)"
				: `calc(${sidePane.chatWidth}px - 1rem)`
			: undefined}
	>
		<div class="mx-auto w-full {floating ? 'px-3' : 'max-w-4xl px-4'} py-1.5">
			<button
				type="button"
				class="flex min-h-11 w-full items-center gap-2 text-left"
				aria-expanded={!collapsed}
				onclick={toggleCollapsed}
			>
				<span class="size-2.5 shrink-0 rounded-full bg-warn" aria-hidden="true"></span>
				<span class="text-sm font-semibold text-ink"
					>{openAgentId
						? m["code.inbox.count_elsewhere"]({ count })
						: m["code.inbox.count"]({ count })}</span
				>
				{#if !collapsed && !floating}
					<span class="hidden text-xs text-ink-muted sm:inline">
						{m["code.inbox.hint"]()}
					</span>
				{/if}
				<LucideChevronDown
					class="ml-auto size-4 shrink-0 text-ink-muted transition-transform {collapsed
						? '-rotate-90'
						: ''}"
				/>
			</button>
			{#if !collapsed}
				<ul
					class="mt-2 scrollbar-custom flex flex-col gap-4 pb-1 {scroll
						? 'max-h-[45dvh] overflow-y-auto'
						: ''}"
				>
					{#each listed as item (item.key)}
						<li
							class="rounded-lg border border-line bg-surface p-3 sm:p-4"
							data-testid="needs-you-item"
						>
							<div class="mb-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
								<span class="min-w-0 truncate font-medium text-ink" title={item.sessionTitle}>
									{item.sessionTitle}
								</span>
								{#if duplicateTitles.has(item.sessionTitle)}
									<span class="shrink-0 text-ink-muted" title={item.sessionId}
										>#{item.sessionId.slice(-4)}</span
									>
								{/if}
								<span class="shrink-0 text-ink-faint">·</span>
								<span class="shrink-0 text-ink-muted">{item.deviceName}</span>
								<span class="{s.PILL} {s.PILL_TONES.warn}">
									{item.kind === "permission" ? item.request.tool : m["code.inbox.question"]()}
								</span>
								<a
									class="ml-auto inline-flex min-h-11 items-center gap-1 py-2 pl-2 font-medium text-accent hover:underline sm:min-h-0 sm:py-0"
									href={inboxAgentHref(item.deviceId, item.workspaceId, item.sessionId)}
								>
									{m["code.inbox.open_agent"]()}
									<LucideExternalLink class="size-3.5" />
								</a>
							</div>
							<CodeAskCard {item} />
						</li>
					{/each}
					{#each browseItems as item (item.elicitationId)}
						<li
							class="rounded-lg border border-line bg-surface p-3 sm:p-4"
							data-testid="needs-you-browse-item"
						>
							<div class="mb-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
								<span class="min-w-0 truncate font-medium text-ink" title={item.conversationTitle}>
									{item.conversationTitle || m["code.inbox.browse_untitled"]()}
								</span>
								<span class="{s.PILL} {s.PILL_TONES.warn}">
									{m["code.inbox.browse_tag"]()}
								</span>
								<a
									class="ml-auto inline-flex min-h-11 items-center gap-1 py-2 pl-2 font-medium text-accent hover:underline sm:min-h-0 sm:py-0"
									href="{base}/conversation/{item.conversationId}"
								>
									{m["code.inbox.open_chat"]()}
									<LucideExternalLink class="size-3.5" />
								</a>
							</div>
							<ToolApprovalCard
								conversationId={item.conversationId}
								request={item.request}
								expiresAt={item.expiresAt}
							/>
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	</section>
{/if}
