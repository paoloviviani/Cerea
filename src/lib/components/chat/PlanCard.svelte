<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import type { MessagePlanUpdate } from "$lib/types/MessageUpdate";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import PlanSteps from "./PlanSteps.svelte";

	interface Props {
		update: MessagePlanUpdate;
	}

	let { update }: Props = $props();

	let isOpen = $state(true);

	let completedCount = $derived(update.steps.filter((s) => s.status === "completed").length);
</script>

<div class="flex max-w-full min-w-0 flex-col items-start">
	<!-- Header row -->
	<button
		type="button"
		class="group/header flex max-w-full cursor-pointer items-center gap-1.5 text-left whitespace-nowrap select-none focus:outline-hidden"
		onclick={() => (isOpen = !isOpen)}
		aria-expanded={isOpen}
		aria-label={isOpen ? m["chat.plan.collapse"]() : m["chat.plan.expand"]()}
	>
		<span
			class="shrink-0 text-sm font-medium transition-colors group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300 {isOpen
				? 'text-ink-muted'
				: 'text-ink-faint'}"
		>
			{m["chat.plan.title"]()}
		</span>
		<span class="shrink-0 rounded-sm bg-sunken px-1 py-px font-mono text-xs text-ink-faint">
			{completedCount}/{update.steps.length}
		</span>
		{#if update.explanation}
			<span class="min-w-0 truncate text-xs text-ink-faint">
				{update.explanation}
			</span>
		{/if}
		<LucideChevronRight
			class="size-3.5 shrink-0 transition-all duration-200 group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300 {isOpen
				? 'rotate-90 text-ink-muted'
				: 'text-ink-faint'}"
		/>
	</button>

	<!-- Expandable content -->
	{#if isOpen}
		<div class="mt-1.5 w-full min-w-0">
			<p class="text-xs break-words text-ink-faint">{update.goal}</p>
			<div class="mt-1.5"><PlanSteps steps={update.steps} /></div>
		</div>
	{/if}
</div>
