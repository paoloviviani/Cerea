<!--
	Which search backend web search runs on. The sibling of the document-reader
	choice on the Knowledge screen, and the same shape: the gateway offers the
	backends, an administrator picks one, an env value (`WEB_SEARCH_MODEL`)
	overrides it.

	A section of the Web tab (`/admin/web#web-search`), beside fetching; the
	anchor id is what the old `/admin/web-search` URL redirects to.
-->
<script lang="ts">
	import { SELECT_NATIVE } from "$lib/components/overlay/styles";
	import { delayedLoading } from "$lib/utils/delayedLoading.svelte";
	import SkeletonBusy from "$lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonFormRow from "$lib/components/skeleton/SkeletonFormRow.svelte";
	import { onMount } from "svelte";
	import { base } from "$app/paths";
	import { m } from "$lib/paraglide/messages";
	import Rich from "$lib/i18n/Rich.svelte";

	interface Status {
		available_backends: string[];
		backend: string | null;
		stored_backend: string | null;
		source: "env" | "stored" | "policy";
		stale: boolean;
	}

	let status = $state<Status | null>(null);
	let choice = $state("");
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let saving = $state(false);
	let failure = $state<string | null>(null);
	let notice = $state<string | null>(null);

	function adopt(next: Status) {
		status = next;
		choice = next.stored_backend ?? "";
	}

	async function request(init?: Parameters<typeof fetch>[1]): Promise<Status> {
		const response = await fetch(`${base}/api/v2/admin/web-search`, init);
		if (!response.ok) {
			const parsed = (await response.json().catch(() => null)) as { message?: string } | null;
			throw new Error(
				parsed?.message ?? m["admin.common.error_status"]({ status: response.status })
			);
		}
		return (await response.json()) as Status;
	}

	onMount(async () => {
		try {
			adopt(await request());
		} catch (err) {
			failure = err instanceof Error ? err.message : m["admin.common.read_failed"]();
		} finally {
			loading = false;
		}
	});

	async function save(event: Event) {
		event.preventDefault();
		saving = true;
		failure = null;
		notice = null;
		try {
			adopt(
				await request({
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ backend: choice || null }),
				})
			);
			notice = m["admin.web_search.saved"]();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["admin.common.save_failed"]();
		} finally {
			saving = false;
		}
	}
</script>

{#snippet code(text: string)}<code>{text}</code>{/snippet}

<form
	id="web-search"
	class="flex scroll-mt-4 flex-col gap-5 rounded-lg border border-line p-5"
	onsubmit={save}
>
	<div class="flex flex-col gap-1">
		<h2 class="font-medium">{m["admin.web_search.title"]()}</h2>
		<p class="text-xs text-ink-faint">
			{m["admin.web_search.description"]()}
		</p>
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
	{:else if status}
		<label class="flex flex-col gap-1">
			<span class="text-sm font-medium">{m["admin.web_search.backend.label"]()}</span>
			{#if status.source === "env"}
				<div class="rounded-lg border border-line p-2 text-sm">
					{status.backend ?? m["admin.web_search.backend.not_offered"]()} —
					<span class="text-xs">{m["admin.web_search.backend.from_env"]()}</span>
				</div>
			{:else}
				<select
					class={SELECT_NATIVE}
					bind:value={choice}
					disabled={status.available_backends.length === 0}
				>
					<option value="">{m["admin.web_search.backend.policy_option"]()}</option>
					{#each status.available_backends as backend (backend)}
						<option value={backend}>{backend}</option>
					{/each}
				</select>
			{/if}
			<span class="text-xs text-ink-faint">
				{#if status.available_backends.length === 0}
					{m["admin.web_search.hint.none"]()}
				{:else if status.source === "env"}
					<Rich
						parts={m["admin.web_search.hint.env"].parts({ name: "WEB_SEARCH_MODEL" })}
						tags={{ code }}
					/>
				{:else if status.stale}
					{m["admin.web_search.hint.stale"]({ backend: status.stored_backend ?? "" })}
				{:else if !status.stored_backend}
					{m["admin.web_search.hint.unchosen"]()}
				{:else}
					{m["admin.web_search.hint.shared"]()}
				{/if}
			</span>
		</label>

		{#if notice}
			<p class="text-sm text-ink-muted">{notice}</p>
		{/if}

		{#if status.source !== "env"}
			<div class="flex justify-end">
				<button
					type="submit"
					disabled={saving || status.available_backends.length === 0}
					class="btn min-h-9 rounded-lg bg-accent-solid px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-solid-hover disabled:opacity-50 max-sm:min-h-11"
				>
					{saving ? m["admin.common.saving"]() : m["admin.common.save"]()}
				</button>
			</div>
		{/if}
	{/if}
</form>
