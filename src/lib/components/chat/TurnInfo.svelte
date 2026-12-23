<!--
	The info dot under an assistant answer, and the overlay it opens: which
	model answered, what it cost in tokens and time, and what the gateway's
	redaction hid. A popover on desktop, a sheet on a phone. The dot is grey,
	yellow when values were hidden, red when the request was refused; the state
	is always named in words too (aria-label, title, and a word in the overlay).
	Everything comes from `message.stats`; a gap shows as "—". The token counts
	are totals over the main model and the helpers (sub-agents); a "Helpers" row
	gives the helpers' share when there was any. The cost is the one exception:
	the server stores the gateway's settled cost when the turn ends
	(`costSource: "gateway"`); until then the stored one is provisional, and it
	is read from the gateway the first time the overlay opens ("…" meanwhile
	when there is none).
-->
<script lang="ts">
	import type { z } from "zod";
	import type { messageCostEndpoint } from "#lib/api/v3/conversations.ts";
	import { apiV3 } from "#lib/utils/apiV3.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { formatDateTime } from "#lib/i18n/format.ts";
	import { FULL_DATE_TIME } from "#lib/i18n/dateOptions.ts";
	import Portal from "#lib/components/Portal.svelte";
	import LucideInfo from "~icons/lucide/info";
	import LucideX from "~icons/lucide/x";
	import { page } from "$app/state";
	import type { Message } from "#lib/types/Message.ts";
	import type { RedactionEntity } from "#lib/types/TurnStats.ts";
	import { REDACTIONS_CONSOLE_PATH } from "#lib/utils/redactionConsole.ts";
	import {
		dotLabel,
		dotState,
		dotStateWord,
		formatCount,
		formatDuration,
		formatSpeed,
		formatTurnCost,
		modeLabel,
		redactionSummary,
		sourceLabel,
		typeName,
	} from "#lib/utils/turnDetails.ts";

	interface Props {
		message: Pick<Message, "stats" | "createdAt" | "id">;
		/** The conversation the answer belongs to; the open chat's, when not given. */
		conversationId?: string;
	}
	let { message, conversationId: conversationIdProp }: Props = $props();

	let open = $state(false);
	let root: HTMLDivElement | undefined = $state();

	// The cost is settled by the gateway after the answer, so it is read the
	// first time the overlay opens (and stored by the server on the message).
	let fetched = $state<{ cost: string; currency: string | null } | null>(null);
	let costLoading = $state(false);
	// Asked at most once per message here, whatever the answer: no gateway, no
	// accounting, or nothing settled all read "—".
	let costAsked = false;
	async function loadCost(conversationId: string) {
		costAsked = true;
		costLoading = true;
		try {
			const res = await apiV3<z.infer<typeof messageCostEndpoint.response>>(
				`/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(message.id)}/cost`
			);
			if (res.available && res.cost) fetched = { cost: res.cost, currency: res.currency ?? null };
		} catch {
			// a failed read is a gap, not an error to show
		} finally {
			costLoading = false;
		}
	}

	const stats = $derived(message.stats);
	// The settled cost read now wins over a provisional one (the stream's sum, main model only).
	const costText = $derived(
		fetched
			? formatTurnCost(fetched.cost, fetched.currency)
			: stats?.cost
				? formatTurnCost(stats.cost, stats.costCurrency)
				: costLoading
					? "…"
					: formatTurnCost(undefined, undefined)
	);
	const dot = $derived(dotState(stats));
	const redaction = $derived(stats?.redaction);
	const hasConsole = $derived((page.data as { consoleEnabled?: boolean }).consoleEnabled === true);
	const when = $derived.by(() => {
		const at = stats?.at ?? (message.createdAt ? new Date(message.createdAt).getTime() : undefined);
		return at === undefined ? "—" : formatDateTime(at, FULL_DATE_TIME);
	});
	function entityLine(entity: RedactionEntity): string {
		return [
			`${entity.count} ${typeName(entity.type, entity.count)}`,
			modeLabel(entity.mode),
			...entity.sources.map(sourceLabel),
		]
			.filter(Boolean)
			.join(" · ");
	}
	// On a desktop the popover is fixed to the page (it would be clipped inside
	// the message list), above the dot, or below it when there is no room above.
	const POPOVER_WIDTH = 320;
	let below = $state(false);
	let placement = $state("");
	let panel: HTMLDivElement | undefined = $state();
	function toggle() {
		if (!open && button) {
			const rect = button.getBoundingClientRect();
			below = rect.top < 380;
			const left = Math.max(
				8,
				Math.min(rect.right - POPOVER_WIDTH, window.innerWidth - POPOVER_WIDTH - 8)
			);
			placement = below
				? `--ti-top:${rect.bottom + 8}px;--ti-bottom:auto;--ti-left:${left}px`
				: `--ti-top:auto;--ti-bottom:${window.innerHeight - rect.top + 8}px;--ti-left:${left}px`;
		}
		open = !open;
		const conversationId = conversationIdProp ?? page.params.id;
		if (open && !costAsked && stats?.costSource !== "gateway" && conversationId)
			void loadCost(conversationId);
	}
	let button: HTMLButtonElement | undefined = $state();
	const blank = (v: string | undefined) => (v && v !== "" ? v : "—");

	$effect(() => {
		if (!open) return;
		const onPointer = (event: PointerEvent) => {
			const target = event.target as Node;
			if (!root?.contains(target) && !panel?.contains(target)) open = false;
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") open = false;
		};
		document.addEventListener("pointerdown", onPointer);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onPointer);
			document.removeEventListener("keydown", onKey);
		};
	});
</script>

<div bind:this={root} class="relative flex items-center">
	<button
		type="button"
		class="btn inline-flex size-6 items-center justify-center rounded-xs p-1 text-ink-faint hover:text-ink-muted focus:ring-0"
		data-testid="turn-info-dot"
		data-state={dot}
		aria-label={dotLabel(dot)}
		aria-haspopup="dialog"
		aria-expanded={open}
		title={dotLabel(dot)}
		onclick={toggle}
		bind:this={button}
	>
		<span
			data-testid="turn-info-glyph"
			class="flex size-4 items-center justify-center rounded-full
				{dot === 'applied' ? 'bg-yellow text-ink' : dot === 'blocked' ? 'bg-red text-white' : ''}"
			aria-hidden="true"
		>
			{#if dot === "neutral"}
				<LucideInfo class="size-3.5" />
			{:else}
				<LucideInfo class="size-3.5" />
			{/if}
		</span>
	</button>

	{#if open}
		<Portal>
			<!-- A phone gets a sheet over a dimmed page; a desktop gets a popover above the dot. -->
			<div
				class="fixed inset-0 z-40 bg-black/30 md:hidden"
				aria-hidden="true"
				onclick={() => (open = false)}
			></div>
			<div
				bind:this={panel}
				style={placement}
				role="dialog"
				aria-label={m["chat.turn_details.title"]()}
				data-testid="turn-info-panel"
				data-placement={below ? "below" : "above"}
				class="border-border fixed inset-x-0 bottom-0 z-50 max-h-[80dvh] overflow-y-auto rounded-t-2xl border bg-surface p-4 text-left text-sm text-ink shadow-xl
				md:inset-x-auto md:top-[var(--ti-top)] md:bottom-[var(--ti-bottom)] md:left-[var(--ti-left)] md:max-h-[70dvh] md:w-80 md:rounded-xl"
			>
				<div class="mb-3 flex items-center justify-between gap-2">
					<h2 class="text-sm font-semibold">{m["chat.turn_details.title"]()}</h2>
					<button
						type="button"
						class="-m-1 btn rounded-xs p-1 text-ink-faint hover:text-ink-muted md:hidden"
						aria-label={m["chat.turn_details.close"]()}
						onclick={() => (open = false)}
					>
						<LucideX />
					</button>
					{#if dotStateWord(dot)}
						<span
							data-testid="turn-info-state"
							class="rounded-full px-2 py-0.5 text-xs font-medium {dot === 'blocked'
								? 'bg-red text-white'
								: 'bg-yellow text-ink'}">{dotStateWord(dot)}</span
						>
					{/if}
				</div>

				<dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
					<dt class="text-ink-muted">{m["chat.turn_details.model"]()}</dt>
					<dd class="text-right" data-testid="turn-info-model">{blank(stats?.model)}</dd>
					<dt class="text-ink-muted">{m["chat.turn_details.input"]()}</dt>
					<dd class="text-right" data-testid="turn-info-input">
						{#if stats?.inputTokens != null && stats.cachedInputTokens}
							{m["chat.turn_details.input_cached"]({
								new: formatCount(Math.max(0, stats.inputTokens - stats.cachedInputTokens)),
								cached: formatCount(stats.cachedInputTokens),
							})}
						{:else}
							{formatCount(stats?.inputTokens)}
						{/if}
					</dd>
					<dt class="text-ink-muted">{m["chat.turn_details.output"]()}</dt>
					<dd class="text-right">{formatCount(stats?.outputTokens)}</dd>
					{#if stats?.reasoningTokens != null}
						<dt class="text-ink-muted">{m["chat.turn_details.reasoning"]()}</dt>
						<dd class="text-right">{formatCount(stats.reasoningTokens)}</dd>
					{/if}
					{#if stats?.subAgentCalls}
						<dt class="text-ink-muted">{m["chat.turn_details.sub_agents"]()}</dt>
						<dd class="text-right" data-testid="turn-info-sub-agents">
							{m["chat.turn_details.sub_agents_value"]({
								input: formatCount(stats.subAgentInputTokens),
								output: formatCount(stats.subAgentOutputTokens),
							})}
						</dd>
					{/if}
					<dt class="text-ink-muted">{m["chat.turn_details.first_token"]()}</dt>
					<dd class="text-right">{formatDuration(stats?.firstTokenMs)}</dd>
					<dt class="text-ink-muted">{m["chat.turn_details.speed"]()}</dt>
					<dd class="text-right">{formatSpeed(stats?.tokensPerSecond)}</dd>
					<dt class="text-ink-muted">{m["chat.turn_details.cost"]()}</dt>
					<dd class="text-right" data-testid="turn-info-cost">{costText}</dd>
					<dt class="text-ink-muted">{m["chat.turn_details.time"]()}</dt>
					<dd class="text-right">{when}</dd>
				</dl>

				{#if stats?.stoppedAt}
					<p class="mt-3 text-xs font-medium" data-testid="turn-info-limit">
						{m["chat.turn_details.stopped_at_limit"]()}
					</p>
				{/if}

				{#if redaction}
					<div class="border-border mt-3 border-t pt-3" data-testid="turn-info-redaction">
						<h3 class="mb-1.5 text-xs font-semibold tracking-wide text-ink-muted uppercase">
							{m["chat.turn_details.redaction.title"]()}
						</h3>
						{#if redaction.blocked}
							<p class="mb-1.5 text-xs font-medium">
								{m["chat.turn_details.redaction.refused"]()}
							</p>
						{/if}
						{#if redaction.applied && redaction.entities.length > 0}
							<p class="text-xs" data-testid="turn-info-summary">
								{redactionSummary(redaction)}
							</p>
							<ul class="mt-2 space-y-1 text-xs text-ink-muted">
								{#each redaction.entities as entity, i (i)}
									<li>{entityLine(entity)}</li>
								{/each}
							</ul>
						{:else if !redaction.applied}
							<p class="text-xs">{m["chat.turn_details.redaction.none"]()}</p>
						{/if}
						{#if redaction.values && redaction.values.length > 0}
							<h4 class="mt-3 mb-1 text-xs font-semibold text-ink-muted">
								{m["chat.turn_details.redaction.values_title"]()}
							</h4>
							<ul class="space-y-0.5 text-xs" data-testid="turn-info-values">
								{#each redaction.values as value, i (i)}
									<li class="break-words">
										{m["chat.turn_details.redaction.value_row"]({
											original: value.original,
											kind: typeName(value.type),
										})}
									</li>
								{/each}
							</ul>
						{/if}
						{#if hasConsole}
							<a
								href={REDACTIONS_CONSOLE_PATH}
								target="_blank"
								rel="noopener noreferrer"
								data-testid="turn-info-console-link"
								class="mt-3 inline-block text-xs text-accent hover:underline"
								>{m["chat.turn_details.redaction.see_all"]()}</a
							>
						{/if}
					</div>
				{/if}
			</div>
		</Portal>
	{/if}
</div>
