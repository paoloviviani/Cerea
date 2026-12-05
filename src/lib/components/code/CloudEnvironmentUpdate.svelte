<!--
	What replaces the generic "upgrade galopin" card under a cloud environment's row. The user cannot
	run an installer there: the environment's galopin comes from the hosted image, and a start always
	makes its container from the manager's current image on the same volume. So when its galopin is
	older than this deployment's, the one action is a restart (stop, then start), which keeps the files,
	but only when a restart would help: the sandbox host's configured image carries a galopin new enough
	(reported by the manager). When the host's image is itself old, or the manager does not say, users see
	nothing: that is the operator's to fix, and the admin Services page says so. Nothing is shown either
	when it is current or the environment is not running.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { cloud, restartCloud } from "$lib/stores/cloudEnvironments.svelte";
	import type { EnvironmentView } from "$lib/types/CloudEnvironment";
	import { galopinNeedsUpgrade } from "$lib/galopinUpgrade";
	import { GALOPIN_LAST_CHANGED } from "$lib/utils/appVersion";

	interface Props {
		env: EnvironmentView;
		/** galopin's version as the environment last reported it. */
		agentVersion: string | undefined;
	}
	let { env, agentVersion }: Props = $props();

	const outdated = $derived(galopinNeedsUpgrade(agentVersion, GALOPIN_LAST_CHANGED));
	const image = $derived(env.machine?.restartImage);
	/** A restart makes the container from the configured image: it helps only if that one is current. */
	const restartHelps = $derived(
		!!image?.galopinVersion &&
			image.differsFromRunning !== false &&
			!galopinNeedsUpgrade(image.galopinVersion, GALOPIN_LAST_CHANGED)
	);
	const busy = $derived(!!cloud.busy[env.id]);
</script>

{#if outdated && restartHelps && env.state === "ready" && env.note === null}
	<div
		class="mb-1.5 ml-7 rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-900/20 dark:text-amber-200"
		data-testid="cloud-update"
	>
		<p class="font-medium">{m["code.cloud.update_available"]()}</p>
		<p class="mt-0.5">{m["code.cloud.update_detail"]()}</p>
		<button
			type="button"
			class="mt-2 h-7 rounded-lg bg-blue-600 px-2.5 font-medium text-white hover:bg-blue-700 disabled:opacity-50"
			disabled={busy}
			onclick={() => void restartCloud(env.id)}
		>
			{busy ? m["code.cloud.updating"]() : m["code.cloud.update_action"]()}
		</button>
	</div>
{/if}
