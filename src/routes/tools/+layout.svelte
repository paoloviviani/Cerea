<script lang="ts">
	import ToolsFrame from "$lib/components/tools/ToolsFrame.svelte";
	import type { LayoutData } from "./$types";
	import type { Snippet } from "svelte";

	interface Props {
		data: LayoutData;
		children: Snippet;
	}

	let { data, children }: Props = $props();
</script>

<ToolsFrame flags={data}>{@render children()}</ToolsFrame>
