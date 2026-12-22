<!--
	When a long chat is summarised for the model (compaction, ADR 0171): the share of the model's
	context window at which it happens.

	A section of the Assistant tab (`/admin/assistant#compaction`).
-->
<script lang="ts">
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonFormRow from "#lib/components/skeleton/SkeletonFormRow.svelte";
	import { onMount } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import Rich from "#lib/i18n/Rich.svelte";

	let percent = $state<number | null>(80);
	let saved = $state(80);
	let min = $state(30);
	let max = $state(90);
	let configurable = $state(true);
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let busy = $state(false);
	let failure = $state<string | null>(null);
	let note = $state<string | null>(null);

	const valid = $derived(
		percent !== null && Number.isInteger(percent) && percent >= min && percent <= max
	);
	const dirty = $derived(percent !== saved);

	async function refusal(response: Response) {
		const parsed = (await response.json().catch(() => null)) as { message?: string } | null;
		return new Error(
			parsed?.message ?? m["admin.common.error_status"]({ status: response.status })
		);
	}

	async function load() {
		try {
			const response = await fetch(`${base}/api/v2/admin/compaction`);
			if (!response.ok) throw await refusal(response);
			const data = await response.json();
			percent = data.percent;
			saved = data.percent;
			min = data.min;
			max = data.max;
			configurable = data.configurable;
		} catch (err) {
			failure = err instanceof Error ? err.message : m["admin.common.read_failed"]();
		} finally {
			loading = false;
		}
	}

	onMount(load);

	async function save() {
		busy = true;
		failure = null;
		note = null;
		try {
			const response = await fetch(`${base}/api/v2/admin/compaction`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ percent }),
			});
			if (!response.ok) throw await refusal(response);
			saved = percent ?? saved;
			note = m["admin.compaction.saved"]();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["admin.common.save_failed"]();
		} finally {
			busy = false;
		}
	}
</script>

{#snippet code(text: string)}<code>{text}</code>{/snippet}

<section id="compaction" class="flex scroll-mt-4 flex-col gap-5 rounded-lg border border-line p-5">
	<div class="flex flex-col gap-1">
		<h2 class="font-medium">{m["admin.compaction.title"]()}</h2>
		<p class="text-xs text-ink-faint">{m["admin.compaction.description"]()}</p>
	</div>

	{#if failure}
		<p class="rounded-lg border border-danger/25 bg-danger-subtle p-3 text-sm text-danger">
			{failure}
		</p>
	{/if}

	{#if sk.visible}
		<SkeletonBusy label={m["admin.common.loading"]()}>
			<SkeletonFormRow count={2} />
		</SkeletonBusy>
	{:else if loading}
		<!-- inside the delay: nothing yet -->
	{:else}
		{#if !configurable}
			<p class="rounded-lg bg-hover px-3 py-2 text-sm text-ink-muted">
				<Rich
					parts={m["admin.common.env_only"].parts({ name: "CHAT_COMPACTION_PERCENT" })}
					tags={{ code }}
				/>
			</p>
		{/if}

		<label class="flex flex-col gap-1 text-sm">
			<span class="font-medium">{m["admin.compaction.label"]()}</span>
			<span class="flex items-center gap-2">
				<input
					type="number"
					{min}
					{max}
					step="1"
					bind:value={percent}
					disabled={!configurable || busy}
					class="min-h-9 w-24 rounded-lg border border-line bg-transparent px-3 py-1.5 max-sm:min-h-11"
					data-testid="compaction-percent"
				/>
				<span class="text-ink-muted">%</span>
			</span>
		</label>

		<div class="flex items-center justify-between gap-3">
			<p class="text-xs text-ink-faint" role="status">{note ?? ""}</p>
			<button
				onclick={save}
				disabled={!configurable || busy || !dirty || !valid}
				class="btn min-h-9 rounded-lg bg-accent-solid px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-solid-hover disabled:opacity-50 max-sm:min-h-11"
			>
				{busy ? m["admin.common.saving"]() : m["admin.common.save"]()}
			</button>
		</div>
	{/if}
</section>
