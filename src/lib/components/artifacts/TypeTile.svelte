<!--
	The glyph and short label of an artifact's type, in a fixed-width tile: the
	same one on the inline cards, the Artifacts list and the side pane header,
	so a PDF looks the same everywhere. Lucide only, muted, no colour per type.
	The type is also always in words next to it, so the tile is decoration.
-->
<script lang="ts">
	let {
		icon: Icon,
		tag,
		size = "md",
	}: {
		icon: typeof import("~icons/lucide/file").default;
		tag?: string;
		size?: "md" | "sm";
	} = $props();
</script>

{#if size === "sm"}
	<span class="inline-flex shrink-0 items-center gap-1 text-ink-muted" aria-hidden="true">
		<Icon class="size-4" />
		{#if tag}<span class="text-xxs font-semibold tracking-normal whitespace-nowrap">{tag}</span
			>{/if}
	</span>
{:else}
	<div
		class="flex h-11 w-11 shrink-0 flex-col items-center justify-center gap-0.5 rounded-md bg-sunken text-ink-muted"
		aria-hidden="true"
		data-testid="artifact-type-icon"
		data-tag={tag}
	>
		<Icon class="size-5" />
		<!-- A label is chosen to fit (TypeTile.svelte.test.ts); one that does not is cut, never spilled. -->
		<span
			class="h-2.5 max-w-full overflow-x-clip text-[10px] leading-none font-semibold tracking-normal text-ellipsis whitespace-nowrap"
			data-testid="artifact-type-tag"
		>
			{tag ?? ""}
		</span>
	</div>
{/if}
