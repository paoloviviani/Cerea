<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import { effortLabel } from "$lib/utils/modelEffortPicker";
	import {
		DEFAULT_EFFORT_LEVELS,
		type EffortRefusal,
		type ReasoningEffort,
	} from "$lib/utils/reasoningEfforts";

	interface Props {
		refusal: EffortRefusal;
		/** The user picked a level the model takes: switch to it and try again. */
		onchange: (level: ReasoningEffort) => void;
	}

	let { refusal, onchange }: Props = $props();

	let choosing = $state(false);
	// What the provider said it takes; if it listed nothing, the three usual ones
	// without the one it just turned down.
	let levels = $derived(
		refusal.expected.length > 0
			? refusal.expected
			: DEFAULT_EFFORT_LEVELS.filter((level) => level !== refusal.rejected)
	);
</script>

<div
	role="status"
	data-exclude-from-copy
	data-testid="effort-refused"
	class="mt-2 w-fit max-w-full rounded-lg border border-danger/25 bg-danger-subtle px-2.5 py-1.5 text-xs text-danger"
>
	<div class="flex items-start gap-1.5">
		<LucideTriangleAlert class="mt-px size-3.5 shrink-0" />
		<span class="min-w-0 break-words">
			{#if refusal.rejected}
				{m["chat.effort_refused.rejected"]({ level: effortLabel(refusal.rejected) })}
			{:else}
				{m["chat.effort_refused.generic"]()}
			{/if}
			{#if refusal.expected.length > 0}
				{m["chat.effort_refused.takes"]({
					levels: refusal.expected.map((level) => effortLabel(level)).join(", "),
				})}
			{/if}
		</span>
	</div>
	<div class="mt-1.5 flex flex-wrap items-center gap-1.5 pl-5">
		<button
			type="button"
			data-testid="effort-refused-change"
			aria-expanded={choosing}
			class="btn inline-flex h-7 items-center rounded-lg border bg-surface px-2 py-1 text-sm text-ink-muted shadow-xs hover:bg-hover"
			onclick={() => (choosing = !choosing)}
		>
			{m["chat.effort_refused.change"]()}
		</button>
		{#if choosing}
			{#each levels as level (level)}
				<button
					type="button"
					data-testid="effort-refused-level"
					data-level={level}
					class="btn inline-flex h-7 items-center rounded-lg border bg-surface px-2 py-1 text-sm text-ink-muted shadow-xs hover:bg-hover"
					onclick={() => onchange(level)}
				>
					{effortLabel(level)}
				</button>
			{/each}
		{/if}
	</div>
</div>
