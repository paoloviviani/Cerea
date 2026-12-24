<!--
	One subagent of the coding agent, in the transcript.

	The panel polls the daemon's subagent roster on turn boundaries and pairs
	each subagent with the Task tool call that spawned it (`toolCallId`); this
	card renders at that anchor in place of the generic tool row — the same
	give-way idiom PlanCard and MemoryCard use. The roster is the authority for
	title, status and subtitle; while a call runs unpaired (the poll has not
	named it yet) the card shows the call's own description as the title and
	reads as running.

	Expanding fetches the subagent's own timeline through the forwarder,
	folds it with the same consumer the parent transcript uses, and renders it
	through the chat's message components — a nested read-only conversation.
	While expanded the timeline re-syncs live: every `activity` tick (the
	parent stream's `childActivity` side channel for this child) and a 1s
	interval both refetch, throttled to at most one fetch per second, so the
	child's output streams without ever merging into the parent's turns. A
	settled row whose roster entry has not moved serves its cache instead.
-->
<script lang="ts">
	import { visibleInterval } from "#lib/utils/visibleInterval.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { setCodeExecutionDisabled } from "#lib/utils/execution/codeExecutionDisabled.ts";
	import { tick } from "svelte";
	import type {
		AgentStreamUpdate,
		CodeSubagentAnchor,
		CodeSubagentStatus,
		SubagentPages,
	} from "#lib/types/CodeAgent.ts";
	import type { Message } from "#lib/types/Message.ts";
	import { consumeAgentUpdates } from "#lib/utils/consumeAgentUpdates.ts";
	import { lastFailedTurnId } from "#lib/utils/generationState.ts";
	import ChatMessage from "#lib/components/chat/ChatMessage.svelte";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import LucideUsers from "~icons/lucide/users";

	/** At most one timeline re-sync per second while expanded. */
	const RESYNC_THROTTLE_MS = 1000;
	/** The safety-net poll while expanded and visible; live activity re-syncs sooner. */
	const RESYNC_POLL_MS = 3000;

	interface Props {
		anchor: CodeSubagentAnchor;
		/** Bumped by the parent view whenever this child's activity arrives
		 * on the parent stream — the cue to re-sync, throttled. */
		activity?: number;
	}

	let { anchor, activity = 0 }: Props = $props();

	// The nested transcript reuses the chat's message components: same reason
	// as the agent view itself, its python fences never execute here.
	setCodeExecutionDisabled();

	let open = $state(false);
	let working = $state(false);
	let failure = $state<string | null>(null);
	/** The folded transcript, and the roster row it was fetched for. */
	let transcript = $state<Message[] | null>(null);
	let fetchedFor: { id: string; updatedAt: string } | null = null;
	let lastFetchAt = 0;
	/** The pages read so far: a refresh reads only the newest again. */
	const pages: SubagentPages = {};

	let title = $derived(
		anchor.subagent?.title || anchor.fallbackTitle || m["code.subagent.fallback_title"]()
	);
	let status = $derived<CodeSubagentStatus>(anchor.subagent?.status ?? "running");
	let subtitle = $derived(anchor.subagent?.subtitle ?? "");
	let expandable = $derived(Boolean(anchor.load));

	const STATUS_LABELS: Record<CodeSubagentStatus, () => string> = {
		running: m["code.subagent.status.running"],
		completed: m["code.subagent.status.completed"],
		failed: m["code.subagent.status.failed"],
		canceled: m["code.subagent.status.canceled"],
	};
	const DOT_TONES: Record<CodeSubagentStatus, string> = {
		running: "bg-accent-solid animate-pulse",
		completed: "bg-ok",
		failed: "bg-danger",
		canceled: "bg-gray-400",
	};

	/** The fold wants an async iterator; a fetched list replays as one. */
	async function* replay(updates: AgentStreamUpdate[]) {
		for (const update of updates) yield update;
	}

	async function refresh() {
		const current = anchor.subagent;
		if (!current || !anchor.load || working) return;
		// A settled row whose roster entry has not moved serves its cache,
		// so reopening (or ticking on) a finished subagent is free; a
		// running one always re-syncs, throttled.
		const settled = current.status !== "running";
		if (
			transcript &&
			fetchedFor?.id === current.id &&
			fetchedFor.updatedAt === current.updatedAt &&
			settled
		) {
			return;
		}
		if (Date.now() - lastFetchAt < RESYNC_THROTTLE_MS) return;
		lastFetchAt = Date.now();
		working = true;
		failure = null;
		try {
			const updates = await anchor.load(pages);
			const folded: Message[] = [];
			await consumeAgentUpdates(replay(updates), folded, {
				isAborted: () => false,
				onAbort: () => {},
				onTurnEvent: () => {},
			});
			transcript = folded;
			// Short of its older pages: asked again, also once settled.
			fetchedFor = pages.before ? null : { id: current.id, updatedAt: current.updatedAt };
			await tick();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.subagent.could_not_load"]();
		} finally {
			working = false;
		}
	}

	async function toggle() {
		open = !open;
		if (!open) return;
		lastFetchAt = 0;
		await refresh();
	}

	// Live re-sync while expanded: the parent's `childActivity` ticks (one
	// per `activity` bump for this child) plus a 1s interval for activity
	// the stream has not framed yet — both funnel through the same
	// throttled refresh, so a fast child still costs at most one
	// `session.sync` per second.
	$effect(() => {
		if (!open) return;
		void activity;
		void refresh();
	});
	$effect(() => {
		if (!open) return;
		return visibleInterval(() => void refresh(), RESYNC_POLL_MS);
	});
</script>

<div class="flex max-w-full min-w-0 flex-col items-stretch">
	<button
		type="button"
		class="group/header flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 text-left whitespace-nowrap select-none focus:outline-hidden"
		onclick={toggle}
		aria-expanded={open}
		aria-label={open
			? m["code.subagent.collapse"]({ title })
			: m["code.subagent.expand"]({ title })}
	>
		<LucideUsers
			class="size-3.5 shrink-0 text-ink-faint transition-colors group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300"
		/>
		<span
			class="min-w-0 shrink truncate text-sm font-medium transition-colors group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300 {open
				? 'text-ink-muted'
				: 'text-ink-faint'}"
			{title}
		>
			{title}
		</span>
		<span
			class="size-2 shrink-0 rounded-full {DOT_TONES[status]}"
			title={STATUS_LABELS[status]()}
			aria-label={STATUS_LABELS[status]()}
		>
		</span>
		{#if subtitle}
			<span class="min-w-0 flex-1 truncate text-xs text-ink-faint">
				{subtitle}
			</span>
		{/if}
		{#if expandable}
			<LucideChevronRight
				class="size-3.5 shrink-0 transition-all duration-200 group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300 {open
					? 'rotate-90 text-ink-muted'
					: 'text-ink-faint'}"
			/>
		{/if}
	</button>

	{#if open}
		<div class="mt-1.5 ml-4 min-w-0 border-l border-line pl-3">
			{#if working && !transcript}
				<p class="py-1 text-xs text-ink-faint">{m["code.subagent.loading"]()}</p>
			{:else if failure && !transcript}
				<p class="py-1 text-xs text-danger">{failure}</p>
			{:else if transcript && transcript.length > 0}
				<div
					class="scrollbar-custom flex max-h-80 min-w-0 flex-col gap-3 overflow-y-auto rounded-lg bg-sunken p-2"
				>
					{#each transcript as message, i (message.id)}
						<ChatMessage
							{message}
							readOnly
							isLast={i === transcript.length - 1}
							isLatestFailedTurn={message.id === lastFailedTurnId(transcript)}
						/>
					{/each}
				</div>
			{:else}
				<p class="py-1 text-xs text-ink-faint">{m["code.subagent.empty"]()}</p>
			{/if}
		</div>
	{/if}
</div>
