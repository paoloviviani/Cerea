<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { Snippet } from "svelte";
	import { fly } from "svelte/transition";
	import { cubicOut } from "svelte/easing";
	import { untrack } from "svelte";
	import LucideX from "~icons/lucide/x";
	import LucideArrowLeft from "~icons/lucide/arrow-left";
	import LucideMaximize2 from "~icons/lucide/maximize-2";
	import LucideMinimize2 from "~icons/lucide/minimize-2";

	import { sidePane, SIDE_PANE_DEFAULT_FRACTION } from "#lib/stores/sidePane.svelte.ts";
	import { pdfDraft } from "#lib/stores/pdfDraft.svelte.ts";
	import { useIsDesktop } from "#lib/utils/isDesktop.svelte.ts";
	import { paneHistory } from "#lib/utils/paneHistory.svelte.ts";

	interface Props {
		/** Accessible name for the pane, e.g. "Artifact panel". */
		label: string;
		/**
		 * Suppresses Escape-to-close while the view has something more urgent bound
		 * to it (a modal of its own, an in-flight generation).
		 */
		escapeDisabled?: boolean;
		/**
		 * The view's own header/body/footer. Receives `resizing` so it can make
		 * iframes pointer-events-none mid-drag — otherwise the frame swallows the
		 * pointer and the drag dies as soon as it crosses into the content.
		 */
		children: Snippet<[boolean]>;
		/**
		 * Opt-in frame header: a title, the view's `actions`, and the pane's close
		 * button. Views that draw their own header (the artifact panel, with its
		 * version and tab controls) leave this unset.
		 */
		title?: string;
		/**
		 * The heading on a phone, for a view that draws its own header on a wider
		 * screen (the artifact panel): there the pane gets the phone header, with
		 * Back and Close, and the view's own controls go below it.
		 */
		mobileTitle?: string;
		actions?: Snippet;
		/** The pane may be expanded over the chat (desktop): the header gets an
		 * Expand / Collapse button, and Escape collapses before it closes. */
		expandable?: boolean;
	}

	let {
		label,
		escapeDisabled = false,
		children,
		title,
		mobileTitle,
		actions,
		expandable = false,
	}: Props = $props();
	let expanded = $derived(expandable && sidePane.isExpanded(sidePane.view));

	/**
	 * The shared frame every side-pane view sits in: a resizable column beside the
	 * chat on desktop, a fullscreen overlay on mobile. Views gate their own
	 * mounting on `sidePane.view`, so only one of them is ever rendered here.
	 */
	const isDesktop = useIsDesktop();

	// Below desktop the pane holds history entries of its own (so the phone's Back
	// steps back or closes it) and the page behind stays put; see paneHistory.
	$effect(() => {
		if (isDesktop.current) return;
		return untrack(() => paneHistory.attach());
	});

	/** Moves focus into the phone pane when it opens. */
	function focusPane(node: HTMLElement) {
		node.focus({ preventScroll: true });
	}
	/** The slide-in is skipped for users who ask for less motion. */
	function slideDuration(): number {
		return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 200;
	}

	let resizing = $state(false);
	let asideEl: HTMLElement | undefined = $state();

	$effect(() => {
		const aside = asideEl;
		const column = aside?.parentElement;
		if (!aside || !column || expanded) return;
		const observer = new ResizeObserver(() => {
			sidePane.chatWidth = column.clientWidth - aside.offsetWidth;
		});
		observer.observe(column);
		observer.observe(aside);
		return () => {
			observer.disconnect();
			sidePane.chatWidth = null;
		};
	});

	function onResizeStart(e: PointerEvent) {
		resizing = true;
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
	}
	function onResizeMove(e: PointerEvent) {
		if (!resizing) return;
		// Clamp against the live chat/pane split (each pane keeps >= 20%) so the
		// drag tracks the pointer 1:1 with no dead zone at the bounds.
		const total = asideEl?.parentElement?.clientWidth ?? window.innerWidth;
		const raw = window.innerWidth - e.clientX;
		sidePane.setWidth(Math.min(Math.max(raw, Math.max(total * 0.2, 300)), total * 0.8));
	}
	function onResizeEnd() {
		resizing = false;
	}

	function handleKeydown(e: KeyboardEvent) {
		// An Escape already consumed by a modal (external-link confirm, fullscreen
		// preview) must not also close the pane
		if (e.defaultPrevented) return;
		if (e.key === "Escape" && sidePane.open && !escapeDisabled) {
			e.preventDefault();
			if (expanded && isDesktop.current) {
				sidePane.setExpanded(sidePane.view, false);
				return;
			}
			sidePane.close();
		}
	}
</script>

<svelte:window onkeydown={handleKeydown} />

{#snippet frameHeader(heading: string)}
	<header
		class="flex h-11 flex-none items-center gap-2 border-b border-line-quiet px-3"
		data-testid="side-pane-header"
	>
		<h2 class="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{heading}</h2>
		{@render actions?.()}
		{#if expandable && isDesktop.current}
			<button
				type="button"
				class="flex h-7 flex-none items-center gap-1 rounded-lg px-2 text-xs text-ink-muted hover:bg-hover hover:text-ink"
				aria-pressed={expanded}
				title={expanded ? m["chat.side_pane.collapse_title"]() : m["chat.side_pane.expand_title"]()}
				data-testid="side-pane-expand"
				onclick={() => sidePane.toggleExpanded(sidePane.view)}
			>
				{#if expanded}
					<LucideMinimize2 class="size-3.5" />
					{m["chat.side_pane.collapse"]()}
				{:else}
					<LucideMaximize2 class="size-3.5" />
					{m["chat.side_pane.expand"]()}
				{/if}
			</button>
		{/if}
		<button
			type="button"
			class="flex size-7 flex-none items-center justify-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink"
			aria-label={m["chat.side_pane.close"]({ label })}
			title={m["chat.side_pane.close_title"]()}
			onclick={() => sidePane.close()}
		>
			<LucideX class="size-4" />
		</button>
	</header>
{/snippet}

{#if isDesktop.current}
	<aside
		bind:this={asideEl}
		class="pointer-events-auto relative {pdfDraft.held
			? 'z-20'
			: 'z-10'} my-1.5 flex h-[calc(100%-0.75rem)] flex-none flex-col overflow-hidden rounded-l-xl border border-r-0 border-line bg-linear-to-r from-page to-surface shadow-[-1px_0_12px_-6px_rgba(0,0,0,0.08)] dark:border-transparent dark:from-sidebar dark:to-page dark:shadow-none"
		style={expanded
			? "position: absolute; inset: 0.375rem 0; height: auto; margin: 0; width: auto; min-width: 0; max-width: none;"
			: `width: ${
					sidePane.widthPx !== null ? `${sidePane.widthPx}px` : SIDE_PANE_DEFAULT_FRACTION
				}; min-width: max(20%, 300px); max-width: 80%;`}
		data-expanded={expanded ? "true" : undefined}
		aria-label={label}
	>
		<!-- resize handle (drag to resize, double-click to reset): an invisible
		     hit zone; the grip pill shows on hover and turns blue mid-drag -->
		<div
			role="separator"
			aria-orientation="vertical"
			class="group absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize transition-colors {expanded
				? 'hidden'
				: ''}"
			onpointerdown={onResizeStart}
			onpointermove={onResizeMove}
			onpointerup={onResizeEnd}
			onpointercancel={onResizeEnd}
			ondblclick={() => sidePane.resetWidth()}
		>
			<span
				class="pointer-events-none absolute top-1/2 left-0.5 h-8 w-1 -translate-y-1/2 rounded-full {resizing
					? 'bg-accent-solid/60 opacity-100'
					: 'bg-gray-300 opacity-0 group-hover:opacity-100'}"
				data-testid="side-pane-grip"
			></span>
		</div>
		{#if title}
			{@render frameHeader(title)}
			<div class="flex min-h-0 flex-1 flex-col">
				{@render children(resizing)}
			</div>
		{:else}
			{@render children(resizing)}
		{/if}
	</aside>
{:else}
	<!-- On a phone the pane is a page of its own: the whole viewport (dynamic, so the
	     browser's bars do not cut it; the safe-area insets keep the notch and the
	     home bar clear), no backdrop and no swipe. Back (the arrow, and the
	     phone's own) steps back inside the view or closes at the top; the X always
	     closes. The history entries that make the phone's Back work are
	     paneHistory's. `pointer-events-auto` is load-bearing: the chat column this
	     renders inside is `pointer-events-none`. -->
	<div
		class="pointer-events-auto fixed inset-0 z-30 flex h-[var(--app-dvh,100dvh)] w-dvw flex-col overflow-hidden overscroll-contain bg-surface pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] outline-none"
		in:fly|global={{ x: "100%", easing: cubicOut, duration: slideDuration() }}
		role="dialog"
		aria-modal="true"
		aria-label={label}
		tabindex="-1"
		data-side-pane
		data-testid="side-pane-mobile"
		use:focusPane
	>
		<header
			class="flex h-12 flex-none items-center gap-1 border-b border-line-quiet px-1.5"
			data-testid="side-pane-header"
		>
			<button
				type="button"
				class="flex size-10 flex-none items-center justify-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink"
				aria-label={m["chat.side_pane.back"]()}
				data-testid="side-pane-back"
				onclick={() => sidePane.back()}
			>
				<LucideArrowLeft class="size-5" />
			</button>
			<h2 class="min-w-0 flex-1 truncate px-1 text-sm font-semibold text-ink">
				{title ?? mobileTitle ?? label}
			</h2>
			{@render actions?.()}
			<button
				type="button"
				class="flex size-10 flex-none items-center justify-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink"
				aria-label={m["chat.side_pane.close"]({ label })}
				title={m["chat.side_pane.close_title"]()}
				data-testid="side-pane-close"
				onclick={() => sidePane.close()}
			>
				<LucideX class="size-5" />
			</button>
		</header>
		<div class="flex min-h-0 flex-1 flex-col">
			{@render children(false)}
		</div>
	</div>
{/if}
