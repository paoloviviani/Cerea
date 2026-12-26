<!--
	"Create cloud environment", beside Pair in the Agents panel. Shown only when the server says
	cloud environments are on for this user; disabled while a create is waiting. At the limit, or
	when the user's sign-in has to be renewed first, pressing it says so (`createCloud`).
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import LucideCloud from "~icons/lucide/cloud";
	import * as s from "#lib/components/overlay/styles.ts";
	import { cloud, createCloud } from "#lib/stores/cloudEnvironments.svelte.ts";

	interface Props {
		/**
		 * `header`: the small button beside Pair; `empty`: the full-width one under it; `page`: a
		 * page's own button, on the Computers page.
		 */
		variant?: "header" | "empty" | "page";
	}
	let { variant = "header" }: Props = $props();

	const creating = $derived(cloud.pending.length > 0);
</script>

{#if cloud.enabled}
	<button
		type="button"
		data-testid="cloud-create"
		class={variant === "header"
			? "flex h-6 items-center gap-1 rounded-lg px-1.5 text-xs text-ink-faint hover:bg-hover disabled:opacity-50 disabled:hover:bg-transparent"
			: variant === "page"
				? s.SECONDARY
				: "mt-2 flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-line bg-surface px-2 text-sm font-medium text-ink hover:bg-sunken disabled:opacity-50 disabled:hover:bg-surface"}
		title={m["code.cloud.create_title"]()}
		aria-label={variant === "page" ? m["code.cloud.new"]() : m["code.cloud.create"]()}
		disabled={creating}
		onclick={() => void createCloud()}
	>
		<LucideCloud class={variant === "header" ? "size-3.5" : "size-4"} />
		{creating
			? m["code.cloud.creating"]()
			: variant === "header"
				? m["code.cloud.create_short"]()
				: variant === "page"
					? m["code.cloud.new"]()
					: m["code.cloud.create"]()}
	</button>
{/if}
