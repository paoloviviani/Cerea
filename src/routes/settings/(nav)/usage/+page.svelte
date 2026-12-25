<!--
	Usage & billing: every enabled `UsageProvider`'s report
	(`GET /api/v3/usage`), plus the billing-group selector that used to live on
	the Application tab (ADR 0061 — a gateway/bill-to concept, so it belongs
	here now).

	A page body runs on the server (AGENTS.md), so this fetches in `onMount`
	rather than a `+page.ts`/`+page.server.ts` load — matching every other
	manager screen in this app (KnowledgeManager, MCPServerManager, the
	Application tab's own billing-org fetch below).
-->
<script lang="ts">
	import { SELECT_NATIVE } from "#lib/components/overlay/styles.ts";
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonFormRow from "#lib/components/skeleton/SkeletonFormRow.svelte";
	import { onMount } from "svelte";
	import { page } from "$app/state";
	import { invalidateAll } from "$app/navigation";
	import { useAPIClient, handleResponse } from "#lib/APIClient.ts";
	import { apiV3 } from "#lib/utils/apiV3.ts";
	import { useSettingsStore } from "#lib/stores/settings.ts";
	import { m } from "#lib/paraglide/messages.js";
	import UsageBar from "#lib/components/settings/UsageBar.svelte";
	import type { UsageReport, UsageSection } from "#lib/types/UsageReport.ts";
	import { summariseQuota, type QuotaSummary } from "#lib/utils/quotaSummary.ts";
	import { formatCurrency, formatNumber } from "#lib/i18n/format.ts";
	import LucideArrowUpRight from "~icons/lucide/arrow-up-right";

	const client = useAPIClient();
	const settings = useSettingsStore();

	let sections = $state<UsageSection[]>([]);
	let summary = $state<QuotaSummary | null>(null);
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let loadError = $state<string | null>(null);

	// Billing group state, moved verbatim from
	// `settings/(nav)/application/+page.svelte`.
	type BillingOrg = { sub: string; name: string; preferred_username: string };
	let billingOrgs = $state<BillingOrg[]>([]);
	let billingOrgsError = $state<string | null>(null);

	function getBillingOrganization() {
		return $settings.billingOrganization ?? "";
	}
	function setBillingOrganization(v: string) {
		settings.update((s) => ({ ...s, billingOrganization: v }));
	}
	async function chooseBillingOrganization(v: string) {
		// The selector's own path. Persisted now, not through the settings
		// store's 300 ms debounce: the reload below re-runs the layout's load
		// functions, and those read what the server has stored — a
		// not-yet-persisted choice would come back as the previous group and
		// the list would not change at all. (The silent sync in `onMount`
		// keeps using `setBillingOrganization`: it follows the server's
		// answer, so it must not write one back.)
		await settings.instantSet({ billingOrganization: v });
		// The model list is per-caller and cached for a minute against a URL
		// that carries the billing group (`+layout.ts`'s `bill-to` query):
		// the reload misses that cache, so the model picker and everything
		// else reading `data.models` shows the new group's models at once.
		await invalidateAll();
	}

	const money = (value: number, unit: string) =>
		/^[A-Z]{3}$/.test(unit) ? formatCurrency(value, unit) : `${formatNumber(value)} ${unit}`;

	async function loadUsage() {
		try {
			const report = await apiV3<UsageReport>("/usage");
			sections = report.sections;
			summary = summariseQuota(report);
		} catch {
			loadError = m["settings.usage.load_failed"]();
		}
	}

	// Which group pays (ADR 0061). The gateway answers this for every
	// deployment, and the endpoint reports an empty list when it cannot, so
	// the section below hides itself.
	async function loadBillingOrgs() {
		if (!page.data.user) return;
		try {
			const data = (await client.user["billing-orgs"].get().then(handleResponse)) as {
				userCanPay: boolean;
				organizations: BillingOrg[];
				currentBillingOrg?: string;
			};
			billingOrgs = data.organizations ?? [];
			// Normalised: no group at all comes back absent, the store holds "".
			// An unnormalised compare wrote "" back and raised a "Saved" toast
			// on every visit.
			if ((data.currentBillingOrg ?? "") !== getBillingOrganization()) {
				setBillingOrganization(data.currentBillingOrg ?? "");
			}
		} catch {
			billingOrgsError = m["settings.usage.billing_load_failed"]();
		}
	}

	// Both requests at once; the pane reveals once, when both have answered, so the billing
	// group never appears a beat after the usage rows.
	onMount(async () => {
		await Promise.all([loadUsage(), loadBillingOrgs()]);
		loading = false;
	});
</script>

{#if !page.data.usageEnabled}
	<!--
		Reachable only by navigating here directly with the flag off — the tab
		itself is already absent from `settings/+layout.svelte`'s `sections`.
	-->
	<div
		class="rounded-lg border border-line bg-surface px-3 py-6 text-center text-sm text-ink-faint"
	>
		{m["settings.usage.unavailable"]()}
	</div>
{:else}
	<div class="flex w-full flex-col gap-4">
		{#if sk.visible}
			<SkeletonBusy region="usage" label={m["settings.usage.loading"]()}>
				<SkeletonFormRow count={4} />
			</SkeletonBusy>
		{:else if loading}
			<!-- inside the delay: nothing yet -->
		{:else if loadError}
			<div class="rounded-lg border border-line bg-surface px-3 py-3 text-sm text-ink-faint">
				{loadError}
			</div>
		{:else if sections.length === 0}
			<p class="text-sm text-ink-faint">{m["settings.usage.none"]()}</p>
		{:else}
			{#if summary}
				<div data-testid="usage-summary" class="rounded-lg border border-line bg-surface px-3 py-3">
					<h2 class="text-sm font-medium text-ink">
						{m["settings.usage.summary_title"]()}
					</h2>
					{#if summary.kind === "limit"}
						<p class="mt-1 text-lg font-semibold text-ink">
							{m["settings.usage.summary_of"]({
								used: money(summary.used, summary.entry.unit),
								limit: money(summary.limit, summary.entry.unit),
							})}
							{#if summary.entry.period}
								<span class="text-sm font-normal text-ink-faint">{summary.entry.period}</span>
							{/if}
						</p>
						<div
							role="progressbar"
							aria-label={m["settings.usage.summary_title"]()}
							aria-valuemin={0}
							aria-valuemax={summary.limit}
							aria-valuenow={summary.used}
							class="mt-2 h-2 w-full overflow-hidden rounded-full bg-sunken"
						>
							<div
								class="h-full rounded-full {summary.percent >= 100
									? 'bg-danger'
									: summary.near
										? 'bg-warn'
										: 'bg-accent-solid'}"
								style="width: {summary.percent}%"
							></div>
						</div>
					{:else}
						<p class="mt-1 text-lg font-semibold text-ink">
							{m["nav.user_menu.quota_spent"]({ used: money(summary.used, summary.entry.unit) })}
						</p>
					{/if}
				</div>
			{/if}
			{#each sections as section (section.title)}
				<div class="rounded-lg border border-line bg-surface px-3">
					<div class="flex items-center justify-between py-3">
						<h2 class="text-sm font-medium text-ink">
							{section.title}
						</h2>
						{#if section.link}
							<a
								href={section.link.href}
								target="_blank"
								rel="noreferrer"
								class="flex items-center gap-1 text-xs text-accent hover:underline"
							>
								{section.link.label}
								<LucideArrowUpRight class="text-xs" />
							</a>
						{/if}
					</div>
					{#if section.error}
						<p class="pb-3 text-xs text-warn">{section.error}</p>
					{:else if section.entries.length === 0}
						<p class="pb-3 text-xs text-ink-faint">
							{m["settings.usage.nothing"]()}
						</p>
					{:else}
						<div class="divide-y divide-line">
							{#each section.entries as entry, i (`${i}:${entry.label}`)}
								<UsageBar {entry} />
							{/each}
						</div>
					{/if}
				</div>
			{/each}
		{/if}

		<!-- Which group pays (ADR 0061). Shown once the gateway names at least
		     one billable group, so a deployment that does not answer shows
		     nothing rather than an empty control. -->
		{#if page.data.user && billingOrgs.length > 0}
			<div class="rounded-lg border border-line bg-surface px-3">
				<div class="flex items-start justify-between gap-3 py-3 max-sm:flex-col">
					<div>
						<div class="text-sm font-medium text-ink">
							{m["settings.usage.billing_group.title"]()}
						</div>
						<p class="text-xs text-ink-faint">
							{m["settings.usage.billing_group.description"]()}
						</p>
					</div>
					<div class="flex items-center">
						{#if billingOrgsError}
							<span class="text-xs text-danger">{billingOrgsError}</span>
						{:else}
							<select
								class={SELECT_NATIVE}
								value={getBillingOrganization()}
								onchange={(e) => chooseBillingOrganization(e.currentTarget.value)}
							>
								{#each billingOrgs as org}
									<option value={org.preferred_username} title={org.name}
										>{org.preferred_username}</option
									>
								{/each}
							</select>
						{/if}
					</div>
				</div>
			</div>
		{/if}
	</div>
{/if}
