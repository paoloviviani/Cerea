<!--
	The model that writes chat titles. Only public models are offered; Automatic
	uses each chat's own model.
	A section of the Assistant tab (`/admin/assistant#titles`).
-->
<script lang="ts">
	import { SELECT_NATIVE } from "#lib/components/overlay/styles.ts";
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonFormRow from "#lib/components/skeleton/SkeletonFormRow.svelte";
	import { onMount } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";

	type Status = {
		model: string | null;
		unused_model: string | null;
		available_models: { id: string; name: string; reasoning: boolean }[];
		configurable: boolean;
	};

	let model = $state("");
	let savedModel = $state("");
	let available = $state<Status["available_models"]>([]);
	let unusedModel = $state<string | null>(null);
	let configurable = $state(true);
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let busy = $state(false);
	let failure = $state<string | null>(null);
	let note = $state<string | null>(null);

	// An unused saved model shows as Automatic, and saving that is how it is cleared.
	const dirty = $derived(model !== savedModel || unusedModel !== null);

	function apply(data: Status) {
		available = data.available_models;
		unusedModel = data.unused_model;
		configurable = data.configurable;
		savedModel = data.model ?? "";
		model = savedModel;
	}

	async function problem(response: Response): Promise<Error> {
		const parsed = (await response.json().catch(() => null)) as { message?: string } | null;
		return new Error(
			parsed?.message ?? m["admin.common.error_status"]({ status: response.status })
		);
	}

	async function load() {
		try {
			const response = await fetch(`${base}/api/v2/admin/title-model`);
			if (!response.ok) throw await problem(response);
			apply(await response.json());
		} catch (err) {
			failure = err instanceof Error ? err.message : m["admin.common.read_failed"]();
		} finally {
			loading = false;
		}
	}

	async function save() {
		busy = true;
		failure = null;
		note = null;
		try {
			const response = await fetch(`${base}/api/v2/admin/title-model`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: model || null }),
			});
			if (!response.ok) throw await problem(response);
			apply(await response.json());
			note = m["admin.titles.saved"]();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["admin.common.save_failed"]();
		} finally {
			busy = false;
		}
	}

	onMount(load);
</script>

<section id="titles" class="flex scroll-mt-4 flex-col gap-5 rounded-lg border border-line p-5">
	<div class="flex flex-col gap-1">
		<h2 class="font-medium">{m["admin.titles.title"]()}</h2>
		<p class="text-xs text-ink-faint">{m["admin.titles.description"]()}</p>
	</div>

	{#if failure}
		<p class="rounded-lg border border-danger/25 bg-danger-subtle p-3 text-sm text-danger">
			{failure}
		</p>
	{/if}

	{#if sk.visible}
		<SkeletonBusy label={m["admin.common.loading"]()}>
			<SkeletonFormRow count={3} />
		</SkeletonBusy>
	{:else if loading}
		<!-- inside the delay: nothing yet -->
	{:else}
		<div class="flex flex-col gap-2">
			<label class="flex flex-col gap-1">
				<span class="text-sm font-medium">{m["admin.titles.label"]()}</span>
				<select
					class={SELECT_NATIVE}
					bind:value={model}
					disabled={busy || !configurable}
					data-testid="title-model"
				>
					<option value="">{m["admin.titles.automatic"]()}</option>
					{#each available as option (option.id)}
						<option value={option.id}>
							{option.name}{option.reasoning ? ` (${m["admin.titles.reasoning"]()})` : ""}
						</option>
					{/each}
				</select>
			</label>
			<p class="text-xs text-ink-faint" data-testid="title-model-hint">
				{m["admin.titles.hint"]()}
			</p>
			{#if unusedModel}
				<p class="text-xs text-ink-muted" data-testid="title-model-unused">
					{m["admin.titles.unused"]({ model: unusedModel })}
				</p>
			{/if}
			{#if !configurable}
				<p class="text-xs text-ink-faint">{m["admin.titles.env_only"]()}</p>
			{/if}
		</div>

		<div class="flex items-center justify-between gap-3">
			<p class="text-xs text-ink-faint">{note ?? ""}</p>
			<button
				onclick={save}
				disabled={busy || !dirty || !configurable}
				class="btn min-h-9 rounded-lg bg-accent-solid px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-solid-hover disabled:opacity-50 max-sm:min-h-11"
				data-testid="save-title-model"
			>
				{busy ? m["admin.common.saving"]() : m["admin.common.save"]()}
			</button>
		</div>
	{/if}
</section>
