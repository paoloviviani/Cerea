<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import LucideChevronRight from "~icons/lucide/chevron-right";

	/** The line a finished turn's run of thinking and tool rows folds behind. The rows themselves
	 * belong to ChatMessage, which shows them while `open`. */
	interface Props {
		toolCount: number;
		open?: boolean;
	}

	let { toolCount, open = $bindable() }: Props = $props();
	const isOpen = $derived(open ?? false);

	let label = $derived(
		toolCount > 0
			? m["chat.tool_calls.called"]({ count: toolCount })
			: m["chat.tool_calls.thought"]()
	);
</script>

<div class="flex max-w-full flex-col items-start select-none">
	<!-- Summary header — aligns with the normal answer block -->
	<button
		type="button"
		class="group/header flex max-w-full cursor-pointer items-center gap-1 text-left whitespace-nowrap focus:outline-hidden"
		onclick={() => (open = !isOpen)}
		aria-label={isOpen ? m["chat.tool_calls.collapse"]() : m["chat.tool_calls.expand"]()}
	>
		<span
			class="shrink-0 text-sm font-medium transition-colors group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300 {isOpen
				? 'text-ink-muted'
				: 'text-ink-faint'}"
		>
			{label}
		</span>
		<LucideChevronRight
			class="size-3.5 shrink-0 transition-all duration-200 group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300 {isOpen
				? 'rotate-90 text-ink-muted'
				: 'text-ink-faint'}"
		/>
	</button>
</div>
