<!--
	The step rows of a plan: a status glyph and the step text, styled by
	status. Shared by the chat's plan card (one per turn) and the /code Tasks
	pane (the session's current list), so the two never drift apart.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import type { PlanStep, PlanStepStatus } from "$lib/types/Plan";
	import LucideCheck from "~icons/lucide/check";
	import LucideLoader from "~icons/lucide/loader";
	import LucideCircle from "~icons/lucide/circle";
	import LucideMinus from "~icons/lucide/minus";

	interface Props {
		steps: PlanStep[];
	}

	let { steps }: Props = $props();

	const stepTextClasses: Record<PlanStepStatus, string> = {
		pending: "text-ink-muted",
		in_progress: "font-medium text-ink-muted",
		completed: "text-ink-faint",
		skipped: "text-ink-faint line-through",
	};
</script>

<ol class="flex w-full list-none flex-col gap-1">
	{#each steps as step, i (i)}
		<li
			data-status={step.status}
			class="flex min-w-0 items-start gap-1.5 text-sm {stepTextClasses[step.status]}"
		>
			<span class="mt-1 shrink-0" aria-hidden="true">
				{#if step.status === "completed"}
					<LucideCheck class="size-3.5 text-ok" />
				{:else if step.status === "in_progress"}
					<LucideLoader class="size-3.5 text-accent" />
				{:else if step.status === "skipped"}
					<LucideMinus class="size-3.5 text-ink-faint" />
				{:else}
					<LucideCircle class="size-3.5 text-ink-faint" />
				{/if}
			</span>
			<span class="min-w-0 break-words">{step.step}</span>
			{#if step.priority === "high"}
				<span
					class="mt-0.5 shrink-0 rounded-sm bg-danger-subtle px-1 text-xxs font-medium text-danger uppercase"
					data-testid="priority-high">{m["chat.plan.priority_high"]()}</span
				>
			{/if}
		</li>
	{/each}
</ol>
