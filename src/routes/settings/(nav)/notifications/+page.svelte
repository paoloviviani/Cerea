<script lang="ts">
	import { page } from "$app/state";
	import { m } from "$lib/paraglide/messages";
	import NotificationSettings from "$lib/components/settings/NotificationSettings.svelte";
</script>

{#if page.data.user}
	<NotificationSettings />
{:else}
	<div
		class="rounded-lg border border-line bg-surface px-3 py-6 text-center text-sm text-ink-faint"
	>
		{m["settings.notifications.sign_in"]()}
	</div>
{/if}
