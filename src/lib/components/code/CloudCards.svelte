<!--
	The cloud environments that are not a computer in the list: the notice to sign in again, the
	ones being made, never paired or failed, and a create still waiting on the server. In the
	Computers tree and on the Computers page.
-->
<script lang="ts">
	import { cloud } from "#lib/stores/cloudEnvironments.svelte.ts";
	import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
	import CloudNotices from "./CloudNotices.svelte";
	import CloudEnvironmentCard from "./CloudEnvironmentCard.svelte";

	// An environment with a machine row is that row (state and actions under it).
	const rowIds = $derived(
		new Set(
			codeDeviceList.devices.flatMap((d) => (d.cloudEnvironmentId ? [d.cloudEnvironmentId] : []))
		)
	);
	const cards = $derived(cloud.environments.filter((e) => !rowIds.has(e.id)));
	/** A create still waiting on the server shows its own card until the server's row stands in for it. */
	const pending = $derived(
		cloud.pending.length > 0 && !cards.some((e) => e.state === "starting") ? cloud.pending[0] : null
	);
</script>

<CloudNotices />
{#each cards as env (env.id)}
	<CloudEnvironmentCard {env} />
{/each}
{#if pending}
	<CloudEnvironmentCard env={null} pendingName={pending.name} />
{/if}
