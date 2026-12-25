<!--
	One `UsageEntry`, rendered as a progress bar when it carries a `limit` and
	a plain stat row otherwise — the one shape that has to serve both Pystino's
	quota bars and a future stat-only provider with no changes here.

	An entry marked `noFigures` (a shared budget: its "used" figure is a
	group's or the deployment's total, which never left the server) renders as
	a statement of what the rule counts and its period, with no amount and no bar.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { formatCurrency, formatNumber } from "#lib/i18n/format.ts";
	import type { UsageEntry } from "#lib/types/UsageReport.ts";

	interface Props {
		entry: UsageEntry;
		/** Smaller, for a popup. */
		compact?: boolean;
	}

	let { entry, compact = false }: Props = $props();

	// A currency code (e.g. "USD", "EUR") reads better formatted than a bare
	// number-and-unit pair; a metric name like "tokens" or "requests" does not.
	const isCurrency = $derived(/^[A-Z]{3}$/.test(entry.unit));

	// In the page's language, not the browser's. An unrecognised currency code
	// from the gateway falls back to the plain number (formatCurrency).
	function format(value: number): string {
		return isCurrency ? formatCurrency(value, entry.unit) : formatNumber(value);
	}

	/** "12 / 50 tokens", or "$12.00 / $50.00" where the unit is a currency. */
	function ratio(used: number, limit: number): string {
		const inputs = { used: format(used), limit: format(limit), unit: entry.unit };
		return isCurrency
			? m["settings.usage_bar.used_of_limit"](inputs)
			: m["settings.usage_bar.used_of_limit_unit"](inputs);
	}

	/** "12 tokens", or "$12.00". */
	function amount(value: number): string {
		return isCurrency
			? format(value)
			: m["settings.usage_bar.with_unit"]({ amount: format(value), unit: entry.unit });
	}

	/** What a shared budget counts, in words: its row has no amount to show it. */
	const counted = $derived.by(() => {
		if (entry.unit === "cost" || isCurrency) return m["settings.usage_bar.spending"]();
		if (entry.unit === "requests") return m["settings.usage_bar.requests"]();
		if (entry.unit === "tokens") return m["settings.usage_bar.tokens"]();
		return entry.unit;
	});

	const percent = $derived(
		!entry.unknown && entry.limit && entry.limit > 0
			? Math.min(100, ((entry.used ?? 0) / entry.limit) * 100)
			: 0
	);
	const nearLimit = $derived(percent >= 90);
</script>

<!-- The figures move to a line of their own when the label leaves no room: they never overflow. -->
<div class={compact ? "py-1" : "py-2"}>
	<div
		class="flex flex-wrap items-baseline justify-between gap-x-2 {compact ? 'text-xs' : 'text-sm'}"
	>
		<span class="min-w-0 break-words {compact ? 'text-ink-faint' : 'font-medium text-ink'}">
			{entry.label}
		</span>
		<span class="ml-auto text-right text-xs text-ink-faint">
			{#if entry.limit !== undefined}
				{#if entry.unknown}
					{m["settings.usage_bar.unknown"]()}
				{:else}
					{ratio(entry.used ?? 0, entry.limit)}
				{/if}
			{:else if entry.noFigures}
				<span class="text-ink-faint"
					>{m["settings.usage_bar.figures_hidden"]({ what: counted })}</span
				>
			{:else}
				{amount(entry.used ?? 0)}
			{/if}
			{#if entry.period}
				<span class="text-ink-faint">· {entry.period}</span>
			{/if}
		</span>
	</div>
	{#if entry.limit !== undefined}
		<div
			role="progressbar"
			aria-label={[entry.label, entry.period].filter(Boolean).join(" · ")}
			aria-valuemin={0}
			aria-valuemax={entry.unknown ? undefined : entry.limit}
			aria-valuenow={entry.unknown ? undefined : entry.used}
			aria-valuetext={entry.unknown
				? m["settings.usage_bar.unknown"]()
				: m["settings.usage_bar.used_of"]({
						used: format(entry.used ?? 0),
						limit: format(entry.limit),
						unit: entry.unit,
					})}
			class="w-full overflow-hidden rounded-full bg-sunken {compact ? 'mt-1 h-1.5' : 'mt-1.5 h-2'}"
		>
			{#if !entry.unknown}
				<div
					class="h-full rounded-full transition-[width] {nearLimit
						? 'bg-danger'
						: 'bg-accent-solid'}"
					style="width: {percent}%"
				></div>
			{/if}
		</div>
	{/if}
</div>
