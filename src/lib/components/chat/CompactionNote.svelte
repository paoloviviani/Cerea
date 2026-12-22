<!--
	Earlier messages were summarised for the model before this answer (compaction, ADR 0171). The
	person still sees every message; this says so quietly and lets them read the summary.

	"running" is shown only while the message is still being generated, so a run that was stopped or
	crashed half way never shows progress for ever. "failed" draws nothing.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { MessageCompactionUpdate } from "#lib/types/MessageUpdate.ts";
	import MarkdownRenderer from "./MarkdownRenderer.svelte";
	import LucideChevronRight from "~icons/lucide/chevron-right";

	interface Props {
		update: MessageCompactionUpdate;
		/** This message is still being generated. */
		loading?: boolean;
	}

	let { update, loading = false }: Props = $props();

	let open = $state(false);
</script>

{#if update.status === "running" && loading}
	<p class="mb-2 text-sm text-ink-faint" role="status" data-testid="compaction-running">
		<span class="router-shimmer">{m["chat.compaction.running"]()}</span>
	</p>
{:else if update.status === "done"}
	<div class="mb-2 text-sm text-ink-faint" data-testid="compaction-done">
		<p>{m["chat.compaction.done"]()}</p>
		{#if update.summary}
			<button
				type="button"
				class="flex cursor-pointer items-center gap-1 text-xs hover:text-ink-muted max-sm:min-h-11"
				aria-expanded={open}
				onclick={() => (open = !open)}
			>
				{open ? m["chat.compaction.hide"]() : m["chat.compaction.show"]()}
				<LucideChevronRight class="size-3.5 transition-transform {open ? 'rotate-90' : ''}" />
			</button>
			{#if open}
				<div
					class="prose prose-sm mt-2 max-w-none border-l-2 border-line pl-3 text-sm text-ink-muted dark:prose-invert"
				>
					<MarkdownRenderer content={update.summary} />
				</div>
			{/if}
		{/if}
	</div>
{/if}
