<!-- Settings → Shared links: the user's own links, and Revoke (ADR 0120). -->
<script lang="ts">
	import { onMount } from "svelte";
	import { m } from "$lib/paraglide/messages";
	import { listShares, revokeShare, type ShareLink } from "$lib/utils/shareLinks";
	import SharedLinksList from "./SharedLinksList.svelte";

	let links = $state<ShareLink[]>([]);
	let enabled = $state(true);
	let loading = $state(true);
	let failure = $state(false);
	let busyId = $state<string | null>(null);

	async function load() {
		try {
			const result = await listShares();
			links = result.data;
			enabled = result.enabled;
		} catch {
			failure = true;
		} finally {
			loading = false;
		}
	}

	onMount(load);

	async function revoke(link: ShareLink) {
		busyId = link.id;
		failure = false;
		try {
			await revokeShare(link.id);
			links = links.map((l) => (l.id === link.id ? { ...l, status: "revoked" as const } : l));
		} catch {
			failure = true;
		} finally {
			busyId = null;
		}
	}
</script>

<section class="flex flex-col gap-4">
	<div>
		<h2 class="text-md font-semibold text-ink">
			{m["share.list.title"]()}
		</h2>
		<p class="text-sm text-ink-muted">{m["share.list.intro"]()}</p>
	</div>
	{#if !enabled}
		<p class="rounded-lg bg-hover px-3 py-2 text-sm text-ink-muted">
			{m["share.list.off"]()}
		</p>
	{/if}
	{#if failure}
		<p class="text-sm text-danger" role="alert">{m["share.list.error"]()}</p>
	{/if}
	{#if loading}
		<p class="text-sm text-ink-faint">{m["share.list.loading"]()}</p>
	{:else if links.length === 0}
		<p
			class="rounded-lg border border-line bg-surface px-3 py-6 text-center text-sm text-ink-faint"
		>
			{m["share.list.empty"]()}
		</p>
	{:else}
		<SharedLinksList {links} {busyId} onrevoke={revoke} />
	{/if}
</section>
