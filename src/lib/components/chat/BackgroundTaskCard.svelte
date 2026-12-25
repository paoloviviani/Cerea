<!--
	A background subagent's lifecycle marker, shown where its task call ran, and the row a
	background command leaves where its result lands (`update.command`).

	opencode 1.18.32 (behind OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS) lets
	the task tool return immediately while the child keeps working after its
	parent turn ends; the finished child's result is injected back as a
	synthetic `<task>` message. Both halves fold into this one marker —
	running, then completed or failed — never as model text. The marker says
	what opencode reported and nothing more: `followUp` means the call
	resumed that child with `task_id` rather than spawning it, and
	`automatic` means the frame came from opencode's own synthetic injection
	rather than a model-authored tool result.

	Drawn in the transcript's own idiom (the muted inline row `PlanCard`
	uses), not the workspace card language: this is a line in a conversation,
	not a panel.
-->
<script lang="ts">
	import * as s from "#lib/components/overlay/styles.ts";
	import { m } from "#lib/paraglide/messages.js";
	import type { MessageBackgroundTaskUpdate } from "#lib/types/MessageUpdate.ts";
	import LucideUsers from "~icons/lucide/users";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import LucideSquareTerminal from "~icons/lucide/square-terminal";

	interface Props {
		update: MessageBackgroundTaskUpdate;
	}

	let { update }: Props = $props();

	let open = $state(false);

	const STATE_LABEL: Record<MessageBackgroundTaskUpdate["state"], () => string> = {
		running: m["chat.background.running"],
		completed: m["chat.background.completed"],
		error: m["chat.background.error"],
		cancelled: m["chat.background.command_cancelled"],
	};

	const COMMAND_LABEL: Record<MessageBackgroundTaskUpdate["state"], () => string> = {
		running: m["chat.background.running"],
		completed: m["chat.background.command_completed"],
		error: m["chat.background.command_error"],
		cancelled: m["chat.background.command_cancelled"],
	};

	const DOT_TONES: Record<MessageBackgroundTaskUpdate["state"], string> = {
		running: "bg-accent-solid animate-pulse",
		error: "bg-danger",
		completed: "bg-ok",
		cancelled: "bg-ink-faint",
	};

	let label = $derived(
		(update.command === undefined ? STATE_LABEL : COMMAND_LABEL)[update.state]()
	);
	let canExpand = $derived(Boolean(update.text?.trim()));
</script>

<div class="flex max-w-full min-w-0 flex-col items-stretch" data-testid="background-task-marker">
	<div class="flex max-w-full min-w-0 items-center gap-1.5 text-sm">
		{#if update.command === undefined}
			<LucideUsers class="size-3.5 shrink-0 text-ink-faint" aria-hidden="true" />
		{:else}
			<LucideSquareTerminal class="size-3.5 shrink-0 text-ink-faint" aria-hidden="true" />
		{/if}
		<span class="shrink-0 font-medium text-ink-muted">{label}</span>
		<span
			class="size-2 shrink-0 rounded-full {DOT_TONES[update.state]}"
			title={update.state}
			aria-label={update.state}
		>
		</span>
		{#if update.command !== undefined}
			<code class="min-w-0 flex-1 truncate font-mono text-xs text-ink-faint" title={update.command}
				>{update.command}</code
			>
		{:else if update.summary}
			<span class="min-w-0 flex-1 truncate text-ink-faint" title={update.summary}>
				{update.summary}
			</span>
		{/if}
		{#if update.followUp}
			<span class="{s.PILL} {s.PILL_TONES.neutral}" title={m["chat.background.follow_up_title"]()}>
				{m["chat.background.follow_up"]()}
			</span>
		{/if}
		{#if update.automatic && update.command === undefined}
			<span class="{s.PILL} {s.PILL_TONES.neutral}" title={m["chat.background.automatic_title"]()}>
				{m["chat.background.automatic"]()}
			</span>
		{/if}
		{#if canExpand}
			<button
				type="button"
				class="flex shrink-0 cursor-pointer items-center gap-0.5 rounded-sm px-1 py-px text-xs text-ink-faint hover:text-ink"
				onclick={() => (open = !open)}
				aria-expanded={open}
				aria-label={open ? m["chat.background.hide_label"]() : m["chat.background.show_label"]()}
			>
				<LucideChevronRight
					class="size-3.5 shrink-0 transition-transform duration-200 {open ? 'rotate-90' : ''}"
				/>
				{open ? m["chat.background.hide"]() : m["chat.background.show"]()}
			</button>
		{/if}
	</div>
	{#if open && canExpand}
		<p
			class="mt-1 ml-4 max-h-40 min-w-0 overflow-y-auto border-l border-line pl-3 text-xs break-words whitespace-pre-wrap text-ink-faint"
		>
			{update.text}
		</p>
	{/if}
</div>
