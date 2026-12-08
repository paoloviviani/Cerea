<script lang="ts">
	import { m } from "$lib/paraglide/messages";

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
			label: m["chat.intro.starter.draft.label"](),
			prompt: m["chat.intro.starter.draft.prompt"](),
			send: false,
		},
		{
			id: "analyse",
			label: m["chat.intro.starter.analyse.label"](),
			prompt: m["chat.intro.starter.analyse.prompt"](),
			send: false,
		},
		{
			id: "plan",
			label: m["chat.intro.starter.plan.label"](),
			prompt: m["chat.intro.starter.plan.prompt"](),
			send: false,
		},
		{
			id: "cerea",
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
				class="rounded-full border border-gray-200 bg-white px-3.5 py-1.5 text-sm whitespace-nowrap text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
				onclick={() => onstarter?.(starter.prompt, starter.send)}
			>
				{starter.label}
			</button>
		</li>
	{/each}
</ul>
