<!--
	The context/usage ring, in the composer's own pill row (M3).

	Shows a percentage when the backend has named a context max, otherwise a
	raw token count — never an invented maximum. Grey below 70%, amber from
	70%, red from 90%, matching the thresholds the popover's numbers back up.
	The popover carries the breakdown (input/output/cache), the last
	compaction, and a manual "Compact now" — the same `DropdownMenu` idiom the
	mode/model pills beside it already use.

	The ring and the context numbers are the engine's (the `usage` side
	channel). Cost and token counts are not: they are what the gateway metered
	for this session's requests (`GET agents/:id/usage`, ADR 0108 item 2b),
	the same for every engine, labelled as such, with the latest turn beside
	the session total. When the engine reports no context figure (no `usage`
	capability, or no frame yet) the ring falls back to the gateway's token
	count rather than vanishing. Hidden entirely when neither source has
	anything — a meter with nothing to show would just be a blank ring.

	Below the context/compaction content, the popup also carries the
	person's Pystino quotas (queued item,
	`reports/2026-09-24-thin-agent-progress.md`): only the entries of
	`GET /api/v3/usage` that carry a `limit` — the quotas the person is
	actually subject to — rendered with the same `UsageBar` the Settings →
	Usage page uses, plus a link to that page. The per-entry consumption list
	(spend/requests/tokens with no limit) belongs on the Settings page, not
	in a composer popup; this component fetches the same report the Settings
	page does and filters client-side, since that page still shows every
	section in full. Fetched when the popup opens and again after each
	completed turn while it stays open — never on a timer — and derived
	through `contextMeterQuotas.ts` so the "no quotas"/"fetch failed"/"quotas"
	split is unit-tested without mounting this component.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { formatNumber } from "#lib/i18n/format.ts";
	import { DropdownMenu } from "bits-ui";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import { base } from "#lib/utils/base.ts";
	import { CodeApiError, compactAgent, getAgentGatewayUsage } from "#lib/codeApi.ts";
	import {
		formatCost,
		formatTokens,
		toGatewayUsage,
		totalTokens,
		type GatewayUsage,
		type TurnSpan,
	} from "#lib/utils/gatewayUsage.ts";
	import { apiV3 } from "#lib/utils/apiV3.ts";
	import type { AgentCompactionUpdate, AgentUsageUpdate } from "#lib/types/CodeAgent.ts";
	import type { UsageReport, UsageSection } from "#lib/types/UsageReport.ts";
	import UsageBar from "#lib/components/settings/UsageBar.svelte";
	import { deriveQuotaDisplay } from "./contextMeterQuotas";
	import LucideArrowUpRight from "~icons/lucide/arrow-up-right";

	interface Props {
		deviceId: string;
		agentId: string;
		/** The latest `usage` side-channel frame, or null before the first one
		 * arrives (a fresh session that has not run a turn yet). */
		usage: AgentUsageUpdate["usage"] | null;
		/** The latest `compaction` side-channel frame, or null if none has
		 * happened this session. */
		lastCompaction: AgentCompactionUpdate | null;
		/** Whether the backend advertised the `usage` capability in `hello` —
		 * the meter renders nothing at all when it did not. */
		supported: boolean;
		/** Whether a turn is live — the same value the composer's send button
		 * swap uses. A falling edge while the popup is open re-fetches quotas. */
		running?: boolean;
		/** The daemon's state changed (a compaction landed) — the same signal
		 * the mode/model pills use to ask the parent to re-read the snapshot. */
		onchanged?: () => void;
		/** Opens the reset-chat confirmation to clear context in a fresh session. */
		onreset?: () => void;
		resetDisabled?: boolean;
	}

	let {
		deviceId,
		agentId,
		usage,
		lastCompaction,
		supported,
		running = false,
		onchanged,
		onreset,
		resetDisabled = false,
	}: Props = $props();

	let quotaSections = $state<UsageSection[] | null>(null);
	let quotaError = $state<string | null>(null);
	let quotaPopupOpen = $state(false);
	let quotaDisplay = $derived(deriveQuotaDisplay(quotaSections, quotaError));

	async function loadQuotas() {
		quotaError = null;
		try {
			const report = await apiV3<UsageReport>("/usage");
			quotaSections = report.sections;
		} catch {
			quotaError = m["code.context.quotas_error"]();
		}
	}

	function onPopupOpenChange(open: boolean) {
		quotaPopupOpen = open;
		if (open) {
			void loadQuotas();
			void loadGateway();
		}
	}

	let gateway = $state<GatewayUsage | null>(null);
	/** The latest turn this page watched run: where its window starts and ends. */
	let turnSpan: TurnSpan | null = null;
	let gatewayLoad = 0;

	async function loadGateway() {
		const load = ++gatewayLoad;
		try {
			const res = await getAgentGatewayUsage(deviceId, agentId, turnSpan);
			// A later read (the next turn ending) supersedes a slow earlier one.
			if (load === gatewayLoad) gateway = toGatewayUsage(res) ?? gateway;
		} catch {
			/* no figures is not an error here: the engine's own meter still shows */
		}
	}

	// The turn's edges, and what each does. `previousRunning` starts undefined
	// (nothing seen yet) rather than snapshotting `running` outside the effect,
	// which Svelte can't tell apart from a stale read: a page opened mid-turn
	// has no start to report, so it asks for the session only.
	let previousRunning: boolean | undefined;
	$effect(() => {
		const wasRunning = previousRunning;
		previousRunning = running;
		if (wasRunning === false && running) {
			turnSpan = { startedAt: Date.now(), endedAt: null };
		}
		if (wasRunning && !running) {
			if (turnSpan && turnSpan.endedAt === null) turnSpan = { ...turnSpan, endedAt: Date.now() };
			// The gateway's rows land as each request finishes; this is the first
			// moment the turn's whole cost is there.
			void loadGateway();
			if (quotaPopupOpen) void loadQuotas();
		}
	});

	// Once on open, and again for another session shown by the same component.
	$effect(() => {
		void agentId;
		void deviceId;
		turnSpan = null;
		gateway = null;
		void loadGateway();
	});

	let compacting = $state(false);
	let compactFailure = $state<string | null>(null);
	/** Whether this deployment's `compact` capability is known unavailable —
	 * learned the first time a "Compact now" click 404s, not guessed up
	 * front: `supported` only tells us about `usage`, a separate capability. */
	let compactUnsupported = $state(false);

	/** The engine's context figures, when it has reported any. */
	let engine = $derived(supported ? usage : null);

	let percent = $derived.by(() => {
		if (!engine?.max) return null;
		const used = engine.used ?? 0;
		return Math.max(0, Math.min(100, Math.round((used / engine.max) * 100)));
	});

	type Tone = "grey" | "amber" | "red";
	let tone = $derived.by((): Tone => {
		if (percent === null) return "grey";
		if (percent >= 90) return "red";
		if (percent >= 70) return "amber";
		return "grey";
	});

	const RING_CLASS: Record<Tone, string> = {
		grey: "text-ink-faint",
		amber: "text-warn",
		red: "text-danger",
	};

	const RADIUS = 7;
	const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
	let dashoffset = $derived(CIRCUMFERENCE * (1 - (percent ?? 0) / 100));

	function formatTokenCount(n: number | undefined): string {
		const value = n ?? 0;
		if (value >= 1000) return `${formatNumber(Math.round(value / 100) / 10)}k`;
		return formatNumber(value);
	}

	let label = $derived(
		percent !== null
			? `${percent}%`
			: engine
				? formatTokenCount(engine.used)
				: gateway?.session
					? formatTokens(totalTokens(gateway.session))
					: ""
	);

	let compactionNote = $derived.by(() => {
		if (!lastCompaction) return null;
		if (lastCompaction.auto === false) return m["code.context.compacted_manually"]();
		if (lastCompaction.auto === true) return m["code.context.compacted_automatically"]();
		return m["code.context.compacted"]();
	});

	async function compactNow() {
		if (compacting) return;
		compacting = true;
		compactFailure = null;
		try {
			await compactAgent(deviceId, agentId);
			onchanged?.();
		} catch (err) {
			if (err instanceof CodeApiError && err.code === "not_supported_by_computer") {
				compactUnsupported = true;
			} else {
				compactFailure = err instanceof Error ? err.message : m["code.context.compact_refused"]();
			}
		} finally {
			compacting = false;
		}
	}

	const menuContentClass = "z-50 rounded-lg border border-line bg-raised p-1 text-ink shadow-md";
</script>

{#if engine || gateway}
	<DropdownMenu.Root bind:open={quotaPopupOpen} onOpenChange={onPopupOpenChange}>
		<DropdownMenu.Trigger
			class="flex h-7 flex-none items-center gap-1.5 rounded-full border border-line bg-surface px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-hover max-sm:h-6 max-sm:w-6 max-sm:justify-center max-sm:gap-0 max-sm:px-0"
			title={m["code.context.title"]()}
		>
			<svg viewBox="0 0 18 18" class="size-3.5 {RING_CLASS[tone]}">
				<circle
					cx="9"
					cy="9"
					r={RADIUS}
					fill="none"
					stroke="currentColor"
					stroke-opacity="0.25"
					stroke-width="2.5"
				/>
				{#if percent !== null}
					<circle
						cx="9"
						cy="9"
						r={RADIUS}
						fill="none"
						stroke="currentColor"
						stroke-width="2.5"
						stroke-linecap="round"
						stroke-dasharray={CIRCUMFERENCE}
						stroke-dashoffset={dashoffset}
						transform="rotate(-90 9 9)"
					/>
				{/if}
			</svg>
			<span class="max-sm:sr-only">{label}</span>
		</DropdownMenu.Trigger>
		<DropdownMenu.Portal>
			<DropdownMenu.Content
				class="{menuContentClass} w-72"
				side="top"
				align="end"
				sideOffset={8}
				trapFocus={false}
				onCloseAutoFocus={(e) => e.preventDefault()}
				interactOutsideBehavior="defer-otherwise-close"
			>
				<div class="space-y-2 px-3 py-2.5 text-xs">
					{#if engine}
						<div class="flex items-center justify-between font-medium text-ink">
							<span>{m["code.context.heading"]()}</span>
							<span>
								{engine.max
									? m["code.context.tokens_of"]({
											used: formatNumber(engine.used ?? 0),
											max: formatNumber(engine.max),
										})
									: m["code.context.tokens"]({ used: formatNumber(engine.used ?? 0) })}
							</span>
						</div>
						<dl class="grid grid-cols-2 gap-x-3 gap-y-1 text-ink-faint">
							<dt>{m["code.context.input"]()}</dt>
							<dd class="text-right">{formatNumber(engine.input ?? 0)}</dd>
							<dt>{m["code.context.output"]()}</dt>
							<dd class="text-right">{formatNumber(engine.output ?? 0)}</dd>
							<dt>{m["code.context.cache_read"]()}</dt>
							<dd class="text-right">{formatNumber(engine.cacheRead ?? 0)}</dd>
							<dt>{m["code.context.reasoning"]()}</dt>
							<dd class="text-right">{formatNumber(engine.reasoning ?? 0)}</dd>
						</dl>
					{/if}
					{#if compactionNote}
						<div class="text-ink-faint">{compactionNote}</div>
					{/if}
					{#if compactFailure}
						<div class="flex items-center gap-1 text-warn">
							<LucideTriangleAlert class="size-3 shrink-0" />
							<span class="min-w-0 truncate" title={compactFailure}>{compactFailure}</span>
						</div>
					{/if}
					{#if !compactUnsupported}
						<button
							type="button"
							class="w-full rounded-md border border-line px-2 py-1 text-center font-medium text-ink-muted transition-colors hover:bg-hover disabled:opacity-60"
							disabled={compacting}
							onclick={() => void compactNow()}
						>
							{compacting ? m["code.context.compacting"]() : m["code.context.compact_now"]()}
						</button>
					{/if}
					{#if onreset}
						<button
							type="button"
							class="w-full rounded-md border border-line px-2 py-1 text-center font-medium text-ink-muted transition-colors hover:bg-hover disabled:opacity-60"
							disabled={resetDisabled}
							data-testid="context-reset-chat"
							onclick={() => {
								quotaPopupOpen = false;
								onreset();
							}}
						>
							{m["code.context.reset_chat"]()}
						</button>
					{/if}

					{#if gateway?.session}
						<div class="space-y-1">
							<div class="font-medium text-ink">
								{m["code.context.cost_heading"]()}
							</div>
							<dl class="grid grid-cols-2 gap-x-3 gap-y-1 text-ink-faint">
								<dt>{m["code.context.this_session"]()}</dt>
								<dd class="text-right" data-testid="gateway-session">
									{formatCost(gateway.session.cost, gateway.currency)}
								</dd>
								<dt class="col-span-2 -mt-0.5 text-xs">
									{m["code.context.cost_tokens"]({
										input: formatTokens(gateway.session.promptTokens),
										output: formatTokens(gateway.session.completionTokens),
									})}
								</dt>
								{#if gateway.turn}
									<dt>{m["code.context.this_turn"]()}</dt>
									<dd class="text-right" data-testid="gateway-turn">
										{formatCost(gateway.turn.cost, gateway.currency)}
									</dd>
								{/if}
							</dl>
							<p class="text-xs text-ink-faint">
								{m["code.context.cost_note"]()}
							</p>
						</div>
					{/if}

					{#if quotaDisplay.kind !== "hidden"}
						<div class="mt-1 border-t border-line pt-2">
							<div class="mb-1 font-medium text-ink">
								{m["code.context.quotas"]()}
							</div>
							{#if quotaDisplay.kind === "error"}
								<div class="flex items-center gap-1 text-warn">
									<LucideTriangleAlert class="size-3 shrink-0" />
									<span>{quotaDisplay.message}</span>
								</div>
							{:else if quotaDisplay.kind === "empty"}
								<p class="text-ink-faint">{m["code.context.no_quotas"]()}</p>
							{:else}
								<div class="mb-1">
									{#each quotaDisplay.quotas as quota, i (`${i}:${quota.label}`)}
										<UsageBar entry={quota} compact />
									{/each}
								</div>
								<a
									href="{base}/settings/usage"
									class="flex items-center gap-1 text-[12px] text-accent hover:underline"
								>
									{m["code.context.settings_usage"]()}
									<LucideArrowUpRight class="text-xs" />
								</a>
							{/if}
						</div>
					{/if}
				</div>
			</DropdownMenu.Content>
		</DropdownMenu.Portal>
	</DropdownMenu.Root>
{/if}
