<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import Modal from "./Modal.svelte";
	import LucideX from "~icons/lucide/x";
	import LucideBlocks from "~icons/lucide/blocks";

	interface Props {
		preprompt: string;
	}

	let { preprompt }: Props = $props();

	let isOpen = $state(false);
</script>

<button
	type="button"
	class="mx-auto flex items-center gap-1.5 rounded-full border border-line-quiet bg-sunken px-3 py-1 text-xs text-ink-faint hover:bg-hover"
	onclick={() => (isOpen = !isOpen)}
	onkeydown={(e) => e.key === "Enter" && (isOpen = !isOpen)}
>
	<LucideBlocks class="text-xs" />
	{m["app.system_prompt.using"]()}
</button>

{#if isOpen}
	<Modal onclose={() => (isOpen = false)} width="w-full max-w-xl!">
		<div class="flex w-full flex-col gap-5 p-6">
			<div class="flex items-start justify-between text-md font-semibold text-ink">
				<h2>{m["app.system_prompt.heading"]()}</h2>
				<button type="button" class="group" onclick={() => (isOpen = false)}>
					<LucideX class="mt-auto text-ink group-hover:text-ink-faint" />
				</button>
			</div>
			<textarea
				disabled
				value={preprompt}
				class="min-h-[420px] w-full resize-none rounded-lg border bg-sunken p-2.5 text-ink-muted max-sm:text-sm"
			></textarea>
		</div>
	</Modal>
{/if}
