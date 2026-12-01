<!--
	"Create cloud environment", beside Pair in the Agents panel. Shown only when the server says
	cloud environments are on for this user; disabled at the limit (the notice under the header
	says "You have 3 of 3 cloud environments"), while a create is waiting, and while the user's
	sign-in has to be renewed first (the notice says so, with its action).
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import IconCloud from "~icons/carbon/cloud";
	import { cloud, createCloud } from "$lib/stores/cloudEnvironments.svelte";

	interface Props {
		/** `header`: the small button beside Pair; `empty`: the full-width one under it. */
		variant?: "header" | "empty";
	}
	let { variant = "header" }: Props = $props();

	const atLimit = $derived(cloud.used >= cloud.limit);
	const creating = $derived(cloud.pending.length > 0);
	const disabled = $derived(atLimit || creating || cloud.signInAgain);
	const title = $derived(
		atLimit
			? m["code.cloud.limit"]({ used: cloud.used, limit: cloud.limit })
			: m["code.cloud.create_title"]()
	);
</script>

{#if cloud.enabled}
	<button
		type="button"
		data-testid="cloud-create"
		class={variant === "header"
			? "flex h-6 items-center gap-1 rounded-lg px-1.5 text-xs text-gray-500 hover:bg-gray-100 disabled:opacity-50 disabled:hover:bg-transparent dark:text-gray-400 dark:hover:bg-gray-700"
			: "mt-2 flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-line bg-surface px-2 text-sm font-medium text-ink hover:bg-sunken disabled:opacity-50 disabled:hover:bg-surface"}
		{title}
		aria-label={m["code.cloud.create"]()}
		{disabled}
		onclick={() => void createCloud()}
	>
		<IconCloud class={variant === "header" ? "size-3.5" : "size-4"} />
		{creating
			? m["code.cloud.creating"]()
			: variant === "header"
				? m["code.cloud.create_short"]()
				: m["code.cloud.create"]()}
	</button>
{/if}
