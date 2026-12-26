<!--
	One collapsible row in the sidebar tree.

	The whole left panel is a tree now: a disclosure triangle, a label, an
	optional count, an optional `+` that opens the thing's create dialog, and
	children that appear when it is open. Everything in the panel is one of
	these or a leaf inside one, which is what makes it read as a structure
	rather than as a pile of links.

	Two details that matter for the keyboard and for screen readers. By default
	the triangle and the label are **one button** — clicking the label expands,
	as it does in every file tree — and it carries `aria-expanded`, so the state
	is announced rather than only drawn. The `+` is a **separate** button beside
	it, because "add one of these" is a different action from "show me them",
	and nesting them would make one unreachable.

	Given an `href`, the label is a **link** instead, and the triangle becomes
	a button of its own ("Expand Projects" / "Collapse Projects", with
	`aria-expanded`): the two are different actions again, so each is its own
	tab stop. A project's folder is one of these.

	The two top-level branches (`prominent`), Projects and Computers, are pages
	too, and are drawn like the rows above them: the icon and the label aligned
	with theirs, the triangle at the row's right end, highlighted while their
	page is open (`active`).

	The `+` is **always drawn**, not revealed on hover. Hover-to-reveal is
	invisible on a touch screen — there is no hover — so the only route to
	"new project" simply never appeared. It is muted instead, and darkens on
	hover and focus.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { Snippet } from "svelte";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import LucidePlus from "~icons/lucide/plus";

	interface Props {
		label: string;
		/** Shown as a muted badge on the right — a count, usually. */
		badge?: string | number;
		/** The count is news (something arrived): drawn always, not only on hover. */
		badgeNew?: boolean;
		open?: boolean;
		/** Indentation depth. 0 is a top-level branch. */
		depth?: number;
		/** Given, an `+` button appears and calls this. */
		onadd?: () => void;
		addTitle?: string;
		/**
		 * Given, the label is a link to this address and only the triangle
		 * expands and collapses.
		 */
		href?: string;
		/** Given, the row itself acts on click instead of toggling. */
		onactivate?: () => void;
		/**
		 * A top-level branch: a row like the ones above it, with the triangle at its
		 * right end. Needs an `href`.
		 */
		prominent?: boolean;
		/** The top-level branch's page is the one open. */
		active?: boolean;
		/**
		 * Given, the row is a drop target for a dragged sidebar chat while this
		 * says yes (`chatDrag` holds what is in flight), and `ondropchat` runs on drop.
		 */
		acceptsChat?: () => boolean;
		ondropchat?: () => void;
		icon?: Snippet;
		/** Row controls of the caller's own — a `⋯` menu, typically. */
		actions?: Snippet;
		children?: Snippet;
	}

	let {
		label,
		badge,
		badgeNew = false,
		open = $bindable(false),
		depth = 0,
		onadd,
		addTitle,
		href,
		onactivate,
		prominent = false,
		active = false,
		acceptsChat,
		ondropchat,
		icon,
		actions,
		children,
	}: Props = $props();

	// A branch with no children snippet is a leaf: no triangle, and the row
	// activates rather than toggling. That keeps "MCP Servers" — which opens a
	// dialog and contains nothing — the same shape as its neighbours.
	const isLeaf = $derived(children === undefined);

	let dropOver = $state(false);

	function toggle() {
		if (onactivate) {
			onactivate();
			return;
		}
		open = !open;
	}
</script>

{#snippet badgeChip()}
	{#if badge !== undefined && badge !== ""}
		<!-- Quiet by default: a count is reference, not news, so it shows when you
		     point at the row or focus into it, or when it is new. A touch screen
		     has no hover, so there it is always drawn (muted). -->
		<span
			data-testid="tree-badge"
			class="shrink-0 rounded-md bg-gray-500/5 px-1.5 py-0.5 text-xs font-normal text-ink-faint transition-opacity {badgeNew
				? ''
				: 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100'}"
		>
			{badge}
		</span>
	{/if}
{/snippet}

{#snippet triangle(classNames: string, size: string)}
	<button
		type="button"
		onclick={toggle}
		aria-expanded={open}
		aria-label={open ? m["nav.tree.collapse"]({ label }) : m["nav.tree.expand"]({ label })}
		title={open ? m["nav.tree.collapse"]({ label }) : m["nav.tree.expand"]({ label })}
		class="flex size-5 shrink-0 items-center justify-center rounded-md hover:bg-selected {classNames}"
	>
		<LucideChevronRight class="{size} transition-transform {open ? 'rotate-90' : ''}" />
	</button>
{/snippet}

<div class="flex flex-col">
	{#if prominent && href}
		<div
			class="group flex h-9 flex-none items-center gap-2.5 rounded-lg pr-1.5 text-smd max-sm:h-10 sm:text-sm desk:h-8 {active
				? 'bg-selected font-medium text-ink'
				: 'text-ink-muted hover:bg-hover hover:text-ink'}"
		>
			<a
				{href}
				aria-current={active ? "page" : undefined}
				class="flex min-w-0 flex-1 items-center gap-2.5 self-stretch rounded-lg pl-2.5 no-underline focus-visible:shadow-focus focus-visible:outline-hidden"
			>
				{#if icon}{@render icon()}{/if}
				<span class="min-w-0 truncate">{label}</span>
			</a>
			{@render badgeChip()}
			{#if actions}{@render actions()}{/if}
			{@render triangle("text-ink-faint", "size-3.5")}
		</div>
	{:else}
		<div
			class="group flex h-9 items-center gap-1 rounded-lg pr-1 text-ink-faint hover:bg-hover hover:text-ink-muted max-sm:h-10 desk:h-8"
			style="padding-left: {0.25 + depth * 0.75}rem"
			class:ring-2={dropOver}
			class:ring-accent={dropOver}
			role="presentation"
			ondragover={(event) => {
				if (!acceptsChat?.()) return;
				event.preventDefault();
				dropOver = true;
			}}
			ondragleave={() => (dropOver = false)}
			ondrop={(event) => {
				if (!acceptsChat?.()) return;
				event.preventDefault();
				dropOver = false;
				ondropchat?.();
			}}
		>
			{#if href}
				<!-- The triangle's box is 20px so it can be hit; the negative margins
				     hand the extra 8px back, so the label sits where it does in a
				     branch that has no link. -->
				{@render triangle("-mx-1", "size-3")}
				<a {href} class="flex min-w-0 flex-1 items-center gap-1.5 self-stretch pl-0.5">
					{#if icon}{@render icon()}{/if}
					<span class="min-w-0 truncate text-xs font-medium">{label}</span>
				</a>
			{:else}
				<button
					type="button"
					onclick={toggle}
					aria-expanded={isLeaf ? undefined : open}
					class="flex min-w-0 flex-1 items-center gap-1.5 text-left"
				>
					{#if !isLeaf}
						<LucideChevronRight
							class="size-3 shrink-0 transition-transform {open ? 'rotate-90' : ''}"
						/>
					{:else}
						<span class="size-3 shrink-0"></span>
					{/if}
					{#if icon}{@render icon()}{/if}
					<span class="min-w-0 truncate text-xs font-medium">{label}</span>
				</button>
			{/if}

			{@render badgeChip()}

			{#if actions}{@render actions()}{/if}

			{#if onadd}
				<button
					type="button"
					onclick={onadd}
					title={addTitle ?? m["nav.tree.new"]({ label: label.toLowerCase() })}
					aria-label={addTitle ?? m["nav.tree.new"]({ label: label.toLowerCase() })}
					class="flex size-5 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-hover hover:text-ink"
				>
					<LucidePlus class="size-3.5" />
				</button>
			{/if}
		</div>
	{/if}

	{#if open && children}
		<div class="flex flex-col gap-px">
			{@render children()}
		</div>
	{/if}
</div>
