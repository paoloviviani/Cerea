<!--
	How a URL somebody pastes into the composer is read.

	The distinction this screen exists to make: **fetching is not searching**.
	Given a plain URL you do not search for it, you fetch it. There is nothing
	to choose (ADR 0167): a page is read directly first, and the browser is the
	fallback whenever one is deployed. This only says whether it is, and whether
	it answers.

	A section of the Web tab (`/admin/web#fetch`), under web search.
-->
<script lang="ts">
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonFormRow from "#lib/components/skeleton/SkeletonFormRow.svelte";
	import * as s from "#lib/components/overlay/styles.ts";
	import { onMount } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import Rich from "#lib/i18n/Rich.svelte";

	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let failure = $state<string | null>(null);
	let renderer = $state<{ configured: boolean; reachable: boolean; reason?: string } | null>(null);
	let retiredSetting = $state(false);

	async function load() {
		try {
			const response = await fetch(`${base}/api/v2/admin/fetching`);
			if (!response.ok) {
				const parsed = (await response.json().catch(() => null)) as { message?: string } | null;
				throw new Error(
					parsed?.message ?? m["admin.common.error_status"]({ status: response.status })
				);
			}
			const data = await response.json();
			renderer = data.renderer ?? null;
			retiredSetting = data.retiredSetting === true;
		} catch (err) {
			failure = err instanceof Error ? err.message : m["admin.common.read_failed"]();
		} finally {
			loading = false;
		}
	}

	onMount(load);
</script>

{#snippet code(text: string)}<code>{text}</code>{/snippet}

<section id="fetch" class="flex scroll-mt-4 flex-col gap-5 rounded-lg border border-line p-5">
	<div class="flex flex-col gap-1">
		<h2 class="font-medium">{m["admin.fetch.title"]()}</h2>
		<p class="text-xs text-ink-faint">
			{m["admin.fetch.description"]()}
		</p>
	</div>

	{#if failure}
		<p class="rounded-lg border border-danger/25 bg-danger-subtle p-3 text-sm text-danger">
			{failure}
		</p>
	{/if}

	{#if sk.visible}
		<SkeletonBusy label={m["admin.common.loading"]()}>
			<SkeletonFormRow count={1} />
		</SkeletonBusy>
	{:else if loading}
		<!-- inside the delay: nothing yet -->
	{:else if renderer}
		{#if retiredSetting}
			<p class="rounded-lg border border-warn/20 bg-warn-subtle p-3 text-sm text-warn">
				<Rich
					parts={m["admin.fetch.retired_setting"].parts({
						name: "FETCH_BACKEND",
						endpoint: "PLAYWRIGHT_WS_ENDPOINT",
					})}
					tags={{ code }}
				/>
			</p>
		{/if}

		<div class="flex flex-col gap-1 rounded-lg border border-line p-3">
			<span class="flex items-center gap-2">
				<span class="text-sm font-medium">{m["admin.fetch.browser"]()}</span>
				{#if !renderer.configured}
					<span
						class="{s.PILL} {s.PILL_TONES.neutral}"
						title={m["admin.fetch.health.not_configured_hint"]({ name: "PLAYWRIGHT_WS_ENDPOINT" })}
					>
						{m["admin.fetch.health.not_configured"]()}
					</span>
				{:else if renderer.reachable}
					<span class="{s.PILL} {s.PILL_TONES.good}">
						{m["admin.fetch.health.reachable"]()}
					</span>
				{:else}
					<span class="{s.PILL} {s.PILL_TONES.warn}" title={renderer.reason}>
						{renderer.reason
							? m["admin.fetch.health.unreachable_reason"]({ reason: renderer.reason })
							: m["admin.fetch.health.unreachable"]()}
					</span>
				{/if}
			</span>
			<span class="text-xs text-ink-muted">
				{#if !renderer.configured}
					{m["admin.fetch.status.direct_only"]()}
				{:else if renderer.reachable}
					{m["admin.fetch.status.fallback"]()}
				{:else}
					{m["admin.fetch.status.fallback_down"]()}
				{/if}
			</span>
		</div>
	{/if}
</section>
