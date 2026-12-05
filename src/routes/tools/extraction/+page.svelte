<script lang="ts">
	import ExtractionTool from "$lib/components/tools/ExtractionTool.svelte";
	import { usePublicConfig } from "$lib/utils/PublicConfig.svelte";
	import { m } from "$lib/paraglide/messages";
	import type { PageData } from "./$types";

	interface Props {
		data: PageData;
	}

	let { data }: Props = $props();
	const publicConfig = usePublicConfig();
</script>

<svelte:head>
	<title>{m["tools.section.extraction"]()} - {publicConfig.PUBLIC_APP_NAME}</title>
</svelte:head>

<div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto p-3 sm:p-6">
	<ExtractionTool status={data.tools.extraction} history={data.history} />
</div>
