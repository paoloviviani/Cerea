<!--
	A cloud environment that is not a machine row yet (being created, starting, or one that never
	paired, stopped or failed): its name, how far it has come, and what the user can do with it.
	Once galopin has connected it becomes a machine in the list and this card goes.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import IconCloud from "~icons/carbon/cloud";
	import { cloud, startCloud, stopCloud } from "$lib/stores/cloudEnvironments.svelte";
	import type { EnvironmentView } from "$lib/types/CloudEnvironment";
	import { cloudStep } from "$lib/utils/cloudEnvironmentSteps";
	import CloudProgress from "./CloudProgress.svelte";
	import CloudEnvironmentStatus from "./CloudEnvironmentStatus.svelte";
	import CloudEnvironmentPanels from "./CloudEnvironmentPanels.svelte";

	interface Props {
		/** The environment, or null for a create still waiting on the server. */
		env: EnvironmentView | null;
		/** The name to show for a create that has no environment yet. */
		pendingName?: string;
	}
	let { env, pendingName = "" }: Props = $props();

	let panel = $state<"rename" | "delete" | null>(null);
	const name = $derived(env?.name || pendingName || m["code.cloud.badge"]());
	const busy = $derived(env ? cloud.busy[env.id] : undefined);
	const BTN =
		"h-7 rounded-lg border border-line bg-surface px-2.5 text-xs font-medium text-ink hover:bg-sunken disabled:opacity-50";
</script>

<div
	class="mx-2 mb-2 rounded-lg border border-line bg-surface p-2 text-xs"
	data-testid="cloud-card"
	data-state={env?.state ?? "creating"}
	aria-label={m["code.cloud.card_label"]({ name })}
>
	<p class="flex items-center gap-1.5 text-sm font-semibold text-ink">
		<IconCloud class="size-4 shrink-0 text-gray-500 dark:text-gray-400" />
		<span class="min-w-0 flex-1 truncate">{name}</span>
	</p>
	<div class="mt-1.5">
		{#if !env}
			<CloudProgress step="creating" {name} />
		{:else if env.state === "starting"}
			<CloudProgress step={cloudStep(env)} {name} />
		{:else if env.state === "ready"}
			<CloudProgress step="ready" {name} />
		{:else}
			<div class="-mb-1 -ml-7"><CloudEnvironmentStatus {env} /></div>
		{/if}
	</div>
	{#if env && env.state !== "starting" && env.state !== "ready"}
		<div class="mt-1.5 flex items-center gap-1.5">
			<button
				type="button"
				class={BTN}
				disabled={!!busy || env.note !== null}
				onclick={() => void startCloud(env.id)}
			>
				{busy === "start" ? m["code.cloud.starting"]() : m["code.cloud.start"]()}
			</button>
			<button
				type="button"
				class="{BTN} text-red-600 dark:text-red-400"
				disabled={!!busy}
				onclick={() => (panel = "delete")}
			>
				{m["code.cloud.delete"]()}
			</button>
		</div>
	{:else if env && env.state === "starting"}
		<div class="mt-1.5 flex items-center gap-1.5">
			<!-- Creating: the server refuses both (409 environment_busy) until it is ready. -->
			<button
				type="button"
				class={BTN}
				disabled={!!busy || env.creating}
				title={env.creating ? m["code.cloud.busy_reason"]() : undefined}
				onclick={() => void stopCloud(env.id)}
			>
				{busy === "stop" ? m["code.cloud.stopping"]() : m["code.cloud.stop"]()}
			</button>
			<button
				type="button"
				class="{BTN} text-red-600 dark:text-red-400"
				disabled={!!busy || env.creating}
				title={env.creating ? m["code.cloud.busy_reason"]() : undefined}
				onclick={() => (panel = "delete")}
			>
				{m["code.cloud.delete"]()}
			</button>
		</div>
	{/if}
	{#if env && panel}
		<div class="mt-1.5 -ml-7">
			<CloudEnvironmentPanels {env} kind={panel} onclose={() => (panel = null)} />
		</div>
	{/if}
</div>
