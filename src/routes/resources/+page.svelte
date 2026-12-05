<!--
	A thin wrapper: the frame, tabs and managers live in
	`components/workspace/WorkspacePanel.svelte` (the page was called Workspace
	before it became Resources), which is what the tests mount.
-->
<script lang="ts">
	import WorkspacePanel from "$lib/components/workspace/WorkspacePanel.svelte";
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
	<title>{m["workspace.title"]()} - {publicConfig.PUBLIC_APP_NAME}</title>
</svelte:head>

<WorkspacePanel {data} />
