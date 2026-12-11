<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import LucideFileText from "~icons/lucide/file-text";
	import LucideFileSearch from "~icons/lucide/file-search";
	import LucideListChecks from "~icons/lucide/list-checks";
	import LucideSparkles from "~icons/lucide/sparkles";

	interface Props {
		/**
		 * A starter was picked. `send: false` means the text is a beginning
		 * ("Help me plan ") that belongs in the composer for the user to finish.
		 */
		onstarter?: (text: string, send: boolean) => void;
	}

	let { onstarter }: Props = $props();

	const starters = [
		{
			id: "draft",
			icon: LucideFileText,
			label: m["chat.intro.starter.draft.label"](),
			prompt: m["chat.intro.starter.draft.prompt"](),
			send: false,
		},
		{
			id: "analyse",
			icon: LucideFileSearch,
			label: m["chat.intro.starter.analyse.label"](),
			prompt: m["chat.intro.starter.analyse.prompt"](),
			send: false,
		},
		{
			id: "plan",
			icon: LucideListChecks,
			label: m["chat.intro.starter.plan.label"](),
			prompt: m["chat.intro.starter.plan.prompt"](),
			send: false,
		},
		{
			id: "cerea",
			icon: LucideSparkles,
			label: m["chat.intro.starter.cerea.label"](),
			prompt: m["chat.intro.starter.cerea.prompt"](),
			send: true,
		},
	];
</script>

<!-- The row sits just above the composer and is as wide as it. The pills centre and wrap,
     so on a phone all four stay in view (two short rows) instead of hiding behind a scroll. -->
<ul
	data-testid="starters"
	class="mb-3 flex w-full max-w-4xl flex-wrap items-center justify-center gap-2"
	aria-label={m["chat.intro.starters_label"]()}
>
	{#each starters as starter (starter.id)}
		<li>
			<button
				type="button"
				data-testid="starter-{starter.id}"
				class="inline-flex h-9 items-center gap-2 rounded-full border border-line bg-surface px-4 text-sm whitespace-nowrap text-ink-muted shadow-sm transition-colors hover:bg-hover hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden"
				onclick={() => onstarter?.(starter.prompt, starter.send)}
			>
				<starter.icon class="size-4 text-ink-faint" aria-hidden="true" />
				{starter.label}
			</button>
		</li>
	{/each}
</ul>
