<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import LucideRotateCw from "~icons/lucide/rotate-cw";
	import LucidePlay from "~icons/lucide/play";

	interface Props {
		/** Regenerate the turn from scratch: the failed attempt is left out of what the model sees. */
		onretry: () => void;
		/** Keep the partial output and ask the model to go on from it. Omitted when nothing was produced. */
		oncontinue?: () => void;
	}

	let { onretry, oncontinue }: Props = $props();

	const button =
		"btn inline-flex h-7 items-center gap-1 rounded-lg border bg-surface px-2 py-1 text-sm text-ink-muted shadow-xs hover:bg-hover";
</script>

<div class="mt-2 flex flex-wrap gap-2" data-exclude-from-copy>
	<button type="button" data-testid="turn-failed-retry" class={button} onclick={onretry}>
		<LucideRotateCw class="text-[.65rem]" />
		{m["chat.turn_failed.retry"]()}
	</button>
	{#if oncontinue}
		<button type="button" data-testid="turn-failed-continue" class={button} onclick={oncontinue}>
			<LucidePlay class="fill-current text-[.65rem]" />
			{m["chat.turn_failed.continue"]()}
		</button>
	{/if}
</div>
