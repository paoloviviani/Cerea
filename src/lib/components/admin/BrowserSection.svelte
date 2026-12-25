<!--
	Browser use (ADR 0144): whether browser setup is offered to users, the largest file the browser
	may download, and the site lists. Off by default. A section of the Assistant tab (`/admin/assistant#browser`).
-->
<script lang="ts">
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonFormRow from "#lib/components/skeleton/SkeletonFormRow.svelte";
	import { onMount } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import Rich from "#lib/i18n/Rich.svelte";

	type Status = {
		enabled: boolean;
		max_file_mb?: number;
		sites_allow: string[];
		sites_deny: string[];
		limits: { maxFileMb?: { min: number; max: number } };
		configurable: boolean;
	};

	let enabled = $state(false);
	let maxFileMb = $state(100);
	let allow = $state("");
	let deny = $state("");
	let saved = $state("");
	let limits = $state<Status["limits"] | null>(null);
	let configurable = $state(true);
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let busy = $state(false);
	let failure = $state<string | null>(null);
	let note = $state<string | null>(null);

	const snapshot = () => JSON.stringify([enabled, maxFileMb, allow, deny]);
	const dirty = $derived(snapshot() !== saved);

	function apply(data: Status) {
		limits = data.limits;
		configurable = data.configurable;
		enabled = data.enabled;
		maxFileMb = data.max_file_mb ?? 100;
		allow = data.sites_allow.join("\n");
		deny = data.sites_deny.join("\n");
		saved = snapshot();
	}

	async function problem(response: Response): Promise<Error> {
		const parsed = (await response.json().catch(() => null)) as { message?: string } | null;
		return new Error(
			parsed?.message ?? m["admin.common.error_status"]({ status: response.status })
		);
	}

	let loadAbort: AbortController | null = null;
	async function load() {
		loadAbort = new AbortController();
		try {
			const response = await fetch(`${base}/api/v2/admin/browser`, { signal: loadAbort.signal });
			if (!response.ok) throw await problem(response);
			apply(await response.json());
		} catch (err) {
			failure = err instanceof Error ? err.message : m["admin.common.read_failed"]();
		} finally {
			loading = false;
		}
	}

	const lines = (text: string) =>
		text
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);

	async function save() {
		busy = true;
		failure = null;
		note = null;
		try {
			const response = await fetch(`${base}/api/v2/admin/browser`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					enabled,
					max_file_mb: Number(maxFileMb),
					sites_allow: lines(allow),
					sites_deny: lines(deny),
				}),
			});
			if (!response.ok) throw await problem(response);
			apply(await response.json());
			note = m["admin.browser.saved"]();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["admin.common.save_failed"]();
		} finally {
			busy = false;
		}
	}

	onMount(() => {
		void load();
		return () => loadAbort?.abort();
	});
</script>

{#snippet code(text: string)}<code>{text}</code>{/snippet}

<section id="browser" class="flex scroll-mt-4 flex-col gap-5 rounded-lg border border-line p-5">
	<div class="flex flex-col gap-1">
		<h2 class="font-medium">{m["admin.browser.title"]()}</h2>
		<p class="text-xs text-ink-faint">{m["admin.browser.description"]()}</p>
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
		{#if !configurable}
			<p class="rounded-lg bg-hover px-3 py-2 text-sm text-ink-muted">
				<Rich
					parts={m["admin.common.env_only"].parts({ name: "CHAT_BROWSER_ENABLED" })}
					tags={{ code }}
				/>
			</p>
		{/if}

		<label class="flex cursor-pointer items-start gap-3 rounded-lg border border-line p-3 text-sm">
			<input
				type="checkbox"
				bind:checked={enabled}
				disabled={!configurable || busy}
				class="mt-1"
				data-testid="browser-toggle"
			/>
			<span class="flex flex-col gap-0.5">
				<span class="font-medium">{m["admin.browser.enable.title"]()}</span>
				<span class="text-xs text-ink-faint">
					{m["admin.browser.enable.description"]()}
				</span>
			</span>
		</label>

		<div class="flex flex-col gap-2">
			<label class="flex max-w-xs flex-col gap-1 text-sm">
				<span class="font-medium">{m["admin.browser.files.label"]()}</span>
				<input
					type="number"
					class="min-h-9 rounded-lg border border-line bg-surface px-3 py-2 text-sm focus:border-line-strong focus:outline-hidden focus-visible:shadow-focus max-sm:min-h-11"
					bind:value={maxFileMb}
					min={limits?.maxFileMb?.min}
					max={limits?.maxFileMb?.max}
					disabled={busy || !configurable}
					data-testid="browser-max-file-mb"
				/>
			</label>
			<p class="text-xs text-ink-faint">{m["admin.browser.files.hint"]()}</p>
		</div>

		<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
			<label class="flex flex-col gap-1">
				<span class="text-sm font-medium">{m["admin.browser.sites.allow.label"]()}</span>
				<textarea
					class="min-h-24 rounded-lg border border-line bg-surface p-2 font-mono text-sm"
					bind:value={allow}
					disabled={busy || !configurable}
					spellcheck="false"
					data-testid="browser-sites-allow"
				></textarea>
				<span class="text-xs text-ink-faint">{m["admin.browser.sites.allow.hint"]()}</span>
			</label>
			<label class="flex flex-col gap-1">
				<span class="text-sm font-medium">{m["admin.browser.sites.deny.label"]()}</span>
				<textarea
					class="min-h-24 rounded-lg border border-line bg-surface p-2 font-mono text-sm"
					bind:value={deny}
					disabled={busy || !configurable}
					spellcheck="false"
					data-testid="browser-sites-deny"
				></textarea>
				<span class="text-xs text-ink-faint">{m["admin.browser.sites.deny.hint"]()}</span>
			</label>
		</div>

		<div class="flex items-center justify-between gap-3">
			<p class="text-xs text-ink-faint">{note ?? ""}</p>
			<button
				onclick={save}
				disabled={!configurable || busy || !dirty}
				class="btn min-h-9 rounded-lg bg-accent-solid px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-solid-hover disabled:opacity-50 max-sm:min-h-11"
				data-testid="browser-save"
			>
				{busy ? m["admin.common.saving"]() : m["admin.common.save"]()}
			</button>
		</div>
	{/if}
</section>
