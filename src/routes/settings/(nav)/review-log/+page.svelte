<!--
	The user's own view of the Auto reviewer's decisions (ADR 0107): the same log component as the
	administrator's, read through the user-scoped endpoint.
-->
<script lang="ts">
	import { page } from "$app/state";
	import { m } from "$lib/paraglide/messages";
	import AgentReviewLog from "$lib/components/admin/AgentReviewLog.svelte";
</script>

<svelte:head><title>{m["settings.tabs.review_log"]()}</title></svelte:head>

{#if page.data.user && page.data.codeAgentsEnabled}
	<AgentReviewLog scope="own" />
{:else}
	<div
		class="rounded-lg border border-line bg-surface px-3 py-6 text-center text-sm text-ink-faint"
	>
		{m["settings.review_log.unavailable"]()}
	</div>
{/if}
