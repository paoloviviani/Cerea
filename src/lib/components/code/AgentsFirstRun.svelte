<!--
	What /code shows when no computer is paired: what an agent is, and the steps that start it
	(pair a computer, or create a cloud environment where the deployment offers them). The
	sidebar's Computers branch is closed until the user opens it, so this is the way in.
-->
<script lang="ts">
	import { goto } from "$app/navigation";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { onMount, untrack } from "svelte";
	import LucideLaptop from "~icons/lucide/laptop";
	import CloudCreateButton from "./CloudCreateButton.svelte";
	import { cloud, useCloudPoll } from "#lib/stores/cloudEnvironments.svelte.ts";
	import { revealComputers } from "#lib/stores/codeComputers.svelte.ts";
	import PairDeviceDialog from "./PairDeviceDialog.svelte";
	import { refreshCodeDevices } from "#lib/stores/codeDeviceList.svelte.ts";
	import type { CodeDeviceView } from "#lib/codeApi.ts";
	import * as s from "#lib/components/overlay/styles.ts";

	/** On a phone the machine tree is in the drawer: given, a button opens it. */
	let { onopenpanel }: { onopenpanel?: () => void } = $props();

	let pairing = $state(false);

	onMount(() => useCloudPoll());
	// A create shows its progress in the Computers tree.
	$effect(() => {
		const keys = cloud.pending.map((create) => create.key);
		untrack(() => revealComputers(keys));
	});

	function paired(device: CodeDeviceView) {
		pairing = false;
		void refreshCodeDevices();
		void goto(`${base}/code?device=${device.id}`, { reset: false });
	}
</script>

<div
	class="pointer-events-auto m-auto flex max-w-sm flex-col items-center px-6 py-10 text-center"
	data-testid="agents-first-run"
>
	<LucideLaptop class="mb-4 size-8 text-ink-faint" />
	<h1 class="mb-2 text-lg font-semibold text-ink">{m["code.first_run.title"]()}</h1>
	<p class="mb-5 text-sm text-ink-muted">{m["code.first_run.body"]()}</p>
	<button type="button" class={s.PRIMARY} onclick={() => (pairing = true)}>
		{m["code.first_run.connect"]()}
	</button>
	<CloudCreateButton variant="empty" />
	{#if onopenpanel}
		<button
			type="button"
			class="mt-3 text-sm text-ink-muted underline md:hidden"
			onclick={onopenpanel}
		>
			{m["code.panel.open_agents"]()}
		</button>
	{/if}
</div>

{#if pairing}
	<PairDeviceDialog onclose={() => (pairing = false)} onpaired={paired} />
{/if}
