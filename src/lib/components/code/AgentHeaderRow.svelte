<!--
	The agent screen's header, on one row: the session name and a status dot on
	the left, the panels on the right. A phone has no room for four labelled
	buttons, so there they sit behind one "Panels" button that opens a bottom
	sheet; on a wider screen they stay inline with their words and fold into
	that same button only when they would not fit on the row (measured, not a
	breakpoint guess).

	The status word is spelled out only where the user must act (waiting, error);
	every other state is a dot with an accessible name and a tooltip. The engine
	label lives in the panels sheet header.
-->
<script lang="ts">
	import { SEGMENTS, SEGMENT, SEGMENT_ON } from "#lib/components/overlay/styles.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { MediaQuery } from "svelte/reactivity";
	import Modal from "#lib/components/Modal.svelte";
	import * as s from "#lib/components/overlay/styles.ts";
	import EngineIcon from "#lib/components/code/EngineIcon.svelte";
	import { engineKey, engineLabel } from "#lib/utils/engineLabel.ts";
	import LucideCodeXml from "~icons/lucide/code-xml";
	import LucideCircleCheck from "~icons/lucide/circle-check";
	import LucideFolder from "~icons/lucide/folder";
	import LucideTerminal from "~icons/lucide/terminal";
	import LucideShapes from "~icons/lucide/shapes";
	import IconDiff from "~icons/lucide/diff";
	import LucideRotateCcw from "~icons/lucide/rotate-ccw";
	// The chat's own side-panel icon and button look (MobileNav, ChatWindow).
	import LucidePanelRight from "~icons/lucide/panel-right";
	import type { CodeTurnState } from "#lib/types/CodeAgent.ts";
	import { setMobileHeader } from "#lib/stores/mobileHeader.svelte.ts";

	export type PaneId = "tasks" | "diff" | "files" | "terminal" | "artifacts";
	export interface PaneItem {
		id: PaneId;
		/** The word in the sheet ("Tasks"). */
		word: string;
		/** The inline button's name, which may carry a figure ("Tasks 0/2"). */
		label: string;
		/** A live count or progress, shown beside the word in the sheet. */
		badge?: string;
		title: string;
		pressed: boolean;
		disabled?: boolean;
		/** Why it is disabled; shown under the word in the sheet. */
		reason?: string;
	}

	interface Props {
		name: string;
		/** The folder the session works in, shown smaller beside the name where there is room. */
		folder?: string;
		path?: string;
		turnState: CodeTurnState | null;
		/** The state's word ("done"). */
		stateLabel: string;
		/** The engine's backend id ("opencode", "acp:goose"), shown as its name and mark in the sheet header. */
		engine?: string;
		items: PaneItem[];
		onselect: (id: PaneId) => void;
		/** The sheet just opened: refresh any figure that is costly to keep live. */
		onopenpanels?: () => void;
		/** Resets the chat to start with clean context in the same workspace. */
		onreset?: () => void;
		resetDisabled?: boolean;
		resetTitle?: string;
		/** Test seam: force the phone layout on or off. */
		phone?: boolean;
		/** Beside a chat: name and state only, never panels or the phone top bar. */
		embedded?: boolean;
	}

	let {
		name,
		folder,
		path,
		turnState,
		stateLabel,
		engine,
		items,
		onselect,
		onopenpanels,
		onreset,
		resetDisabled = false,
		resetTitle,
		phone,
		embedded = false,
	}: Props = $props();

	const phoneQuery = new MediaQuery("(max-width: 639px)");
	let isPhone = $derived(phone ?? phoneQuery.current);
	// The app's top bar (MobileNav) shows below `md`; there the name, dot and
	// Panels button live in that bar and this component renders no row.
	const barQuery = new MediaQuery("(max-width: 767px)");
	let inBar = $derived(!embedded && (phone ?? barQuery.current));

	const DOT: Record<CodeTurnState, string> = {
		done: "bg-ok",
		running: "animate-pulse bg-accent-solid",
		"waiting-permission": "bg-warn",
		error: "bg-danger",
		idle: "bg-gray-400",
	};
	/** Needs the user's attention: the word stays next to the dot. */
	let spelledOut = $derived(turnState === "waiting-permission" || turnState === "error");

	// Fold on width: the inline group is always rendered (hidden, out of flow,
	// when folded) so its natural width stays measurable; it folds when it plus
	// a readable name no longer fit the row.
	const NAME_MIN = 160;
	let rowEl = $state<HTMLElement>();
	let groupEl = $state<HTMLElement>();
	let overflowing = $state(false);
	let folded = $derived(isPhone || inBar || overflowing);

	function measure() {
		if (!rowEl || !groupEl) return;
		const dot = rowEl.querySelector<HTMLElement>("[data-status]")?.offsetWidth ?? 0;
		const reset =
			rowEl.querySelector<HTMLElement>("[data-testid=reset-chat-button]")?.offsetWidth ?? 0;
		overflowing = groupEl.offsetWidth + dot + reset + NAME_MIN + 24 > rowEl.clientWidth;
	}
	$effect(() => {
		if (!rowEl || !groupEl) return;
		const ro = new ResizeObserver(measure);
		ro.observe(rowEl);
		ro.observe(groupEl);
		measure();
		return () => ro.disconnect();
	});
	$effect(() => {
		if (!inBar) return;
		return setMobileHeader(barContent);
	});

	let sheetOpen = $state(false);
	function pick(item: PaneItem) {
		if (item.disabled) return;
		sheetOpen = false;
		onselect(item.id);
	}
	const ICONS = {
		tasks: LucideCircleCheck,
		diff: IconDiff,
		files: LucideFolder,
		terminal: LucideTerminal,
		artifacts: LucideShapes,
	} as const;
	/** Anything open, so the collapsed button can show it is on. */
	let anyPressed = $derived(items.some((i) => i.pressed));
	// The chat's side-panel button, as MobileNav (bare, in the bar) and
	// ChatWindow (bordered, on desktop) draw it.
	let panelsClass = $derived(
		inBar
			? `flex h-12 w-6 shrink-0 items-center justify-center text-lg ${anyPressed ? "text-accent" : ""}`
			: `flex size-8 shrink-0 items-center justify-center rounded-xl border bg-raised text-sm font-medium shadow-xs hover:bg-hover ${
					anyPressed ? "border-accent text-accent" : "border-line text-ink-muted hover:text-ink"
				}`
	);
</script>

{#snippet lead()}
	<LucideCodeXml class="size-4 shrink-0 text-ink-muted" />
	{#if name}
		<span class="min-w-0 truncate text-sm font-medium text-ink" title={path}>{name}</span>
	{/if}
	{#if folder && folder !== name && !inBar}
		<!-- Gives way to the name first. -->
		<span
			class="min-w-0 shrink-[3] truncate text-xs text-ink-faint max-sm:hidden"
			title={path}
			data-testid="header-folder">{folder}</span
		>
	{/if}
	{#if turnState}
		<span class="inline-flex shrink-0 items-center" data-status>
			{#if spelledOut}
				<span
					class="{s.PILL} {turnState === 'error' ? s.PILL_TONES.bad : s.PILL_TONES.warn}"
					data-testid="status-word"
				>
					<span class="size-2 rounded-full {DOT[turnState]}" aria-hidden="true"></span>
					{stateLabel}
				</span>
			{:else}
				<span
					class="size-2.5 rounded-full {DOT[turnState]}"
					role="img"
					aria-label={stateLabel}
					title={stateLabel}
					data-testid="status-dot"
				></span>
			{/if}
		</span>
	{/if}
{/snippet}

{#snippet panelsButton()}
	{#if folded}
		<button
			type="button"
			class={panelsClass}
			aria-label={m["code.view.panels"]()}
			aria-haspopup="dialog"
			title={m["code.view.panels"]()}
			data-testid="panels-button"
			onclick={() => {
				sheetOpen = true;
				onopenpanels?.();
			}}
		>
			<LucidePanelRight />
		</button>
	{/if}
{/snippet}

<!-- The phone top bar's version: the icon, name and dot shrink and truncate,
     the Panels button keeps its place at the right. -->
{#snippet barContent()}
	<div class="flex min-w-0 flex-1 items-center gap-2" data-testid="agent-header">
		<div class="flex min-w-0 flex-1 items-center gap-2">
			{@render lead()}
		</div>
		{@render panelsButton()}
	</div>
{/snippet}

{#if !inBar}
	<div
		bind:this={rowEl}
		class="relative flex min-w-0 items-center gap-2"
		data-testid="agent-header"
	>
		{@render lead()}
		<span class="min-w-0 flex-1"></span>

		{#if onreset}
			<button
				type="button"
				class="flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-line bg-raised px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
				title={resetTitle ?? m["code.view.reset_button_title"]()}
				aria-label={m["code.view.reset"]()}
				disabled={resetDisabled}
				data-testid="reset-chat-button"
				onclick={onreset}
			>
				<LucideRotateCcw class="size-3.5" />
				{#if !embedded}
					<span class="max-sm:hidden">{m["code.view.reset"]()}</span>
				{/if}
			</button>
		{/if}

		<div
			hidden={embedded}
			bind:this={groupEl}
			class="{SEGMENTS} items-center whitespace-nowrap {folded
				? 'pointer-events-none invisible absolute right-0'
				: ''}"
			data-testid="pane-buttons"
			inert={folded}
		>
			{#each embedded ? [] : items as item (item.id)}
				{@const Icon = ICONS[item.id]}
				<button
					type="button"
					class="{SEGMENT} h-7 {item.pressed ? SEGMENT_ON : ''}"
					aria-pressed={item.pressed}
					title={item.title}
					disabled={item.disabled}
					onclick={() => onselect(item.id)}
				>
					<Icon class="size-4" />
					{item.label}
				</button>
			{/each}
		</div>
		{#if !embedded}
			{@render panelsButton()}
		{/if}
	</div>
{/if}

{#if sheetOpen}
	<Modal
		sheet
		width="sm:max-w-sm"
		labelledBy="panels-sheet-title"
		onclose={() => (sheetOpen = false)}
	>
		<div class="p-4 pb-6" data-testid="panels-sheet">
			<h2 id="panels-sheet-title" class="text-base font-semibold text-ink">
				{m["code.view.panels"]()}
			</h2>
			<p class="mb-3 flex items-center gap-1.5 text-xs text-ink-muted" data-testid="panels-engine">
				{#if engine}<EngineIcon engine={engineKey(engine)} class="size-3.5 shrink-0" />{/if}
				<span>{engine ? `${engineLabel(engine)} · ${stateLabel}` : stateLabel}</span>
			</p>
			<ul class="flex flex-col gap-1">
				{#each items as item (item.id)}
					{@const Icon = ICONS[item.id]}
					<li>
						<button
							type="button"
							class="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-ink hover:bg-hover disabled:opacity-60 {item.pressed
								? 'bg-accent-subtle'
								: ''}"
							aria-pressed={item.pressed}
							aria-label={item.badge ? `${item.word} ${item.badge}` : item.word}
							aria-describedby={item.disabled && item.reason
								? `panel-reason-${item.id}`
								: undefined}
							disabled={item.disabled}
							title={item.title}
							onclick={() => pick(item)}
						>
							<Icon class="size-4 shrink-0 text-ink-muted" />
							<span class="flex min-w-0 flex-1 flex-col">
								<span>{item.word}</span>
								{#if item.disabled && item.reason}
									<span id="panel-reason-{item.id}" class="text-xs text-ink-muted"
										>{item.reason}</span
									>
								{/if}
							</span>
							{#if item.badge}
								<span
									class="shrink-0 rounded-full bg-sunken px-2 py-0.5 text-xs font-medium text-ink-muted tabular-nums"
									data-testid="panel-badge">{item.badge}</span
								>
							{/if}
						</button>
					</li>
				{/each}
			</ul>
			{#if onreset}
				<div class="mt-2 border-t border-line pt-2">
					<button
						type="button"
						class="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-ink hover:bg-hover disabled:opacity-60"
						title={resetTitle ?? m["code.view.reset_button_title"]()}
						disabled={resetDisabled}
						data-testid="panels-reset-chat"
						onclick={() => {
							sheetOpen = false;
							onreset();
						}}
					>
						<LucideRotateCcw class="size-4 shrink-0 text-ink-muted" />
						<span>{m["code.view.reset"]()}</span>
					</button>
				</div>
			{/if}
		</div>
	</Modal>
{/if}
