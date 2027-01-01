<!--
	The one ⋯ menu a row of the agents panel carries (machine, workspace,
	session): every action of the row, so the row itself shows none besides
	its link. The trigger keeps its slot in the row at all times and is only
	made transparent on a pointer that can hover (`.nav-reveal`, styled in
	CodeNavTree), so the row never shifts when it appears; on a touch screen
	it is always there and a 44px target. Open state is the caller's, so a
	long-press on the row can open the same menu. A session row of the
	sidebar's list uses it too, with that list's own trigger (`triggerClass`),
	which needs nothing from CodeNavTree.
-->
<script module lang="ts">
	const ITEM =
		"flex h-9 items-center gap-2 rounded-md px-2 text-sm select-none focus-visible:outline-hidden sm:h-8";
	/** An ordinary action. */
	export const MENU_ITEM = `${ITEM} text-ink-muted data-highlighted:bg-gray-100 dark:data-highlighted:bg-white/10`;
	/** A destructive one: last in its menu, in red. */
	export const MENU_ITEM_DANGER = `${ITEM} text-danger data-highlighted:bg-red-50 dark:data-highlighted:bg-red-500/10`;
</script>

<script lang="ts">
	import { onDestroy, type Snippet } from "svelte";
	import { DropdownMenu } from "bits-ui";
	import IconKebab from "~icons/lucide/ellipsis";

	interface Props {
		open: boolean;
		onOpenChange: (open: boolean) => void;
		/** The trigger's accessible name and tooltip. */
		label: string;
		/** The trigger's whole look, in place of the tree's. */
		triggerClass?: string;
		iconClass?: string;
		disabled?: boolean;
		children: Snippet;
	}
	let {
		open,
		onOpenChange,
		label,
		triggerClass = "nav-kebab nav-reveal ml-0.5 flex size-6 shrink-0 items-center justify-center rounded-lg text-ink-faint hover:bg-hover data-[state=open]:bg-sunken dark:data-[state=open]:bg-gray-700",
		iconClass = "size-3.5",
		disabled = false,
		children,
	}: Props = $props();

	// A row can go while its menu is open (a session that stops waiting). Tell the caller, or the
	// menu opens by itself when the row comes back.
	onDestroy(() => {
		if (open) onOpenChange(false);
	});
</script>

<DropdownMenu.Root {open} {onOpenChange}>
	<DropdownMenu.Trigger class={triggerClass} title={label} aria-label={label} {disabled}>
		<IconKebab class={iconClass} />
	</DropdownMenu.Trigger>
	<DropdownMenu.Portal>
		<DropdownMenu.Content
			class="app-menu z-50 max-w-72 rounded-lg border border-line bg-raised p-1 text-ink shadow-md"
			side="bottom"
			align="end"
			sideOffset={6}
			// No body lock (pointer-events: none, overflow: hidden) while open: bits-ui puts it on <body>
			// and takes it off in a later timer, so a row that goes while its menu is open can leave the
			// whole window unclickable (C239). The menu closes on an outside press by itself.
			preventScroll={false}
			trapFocus={false}
			onCloseAutoFocus={(e) => e.preventDefault()}
			interactOutsideBehavior="defer-otherwise-close"
		>
			{@render children()}
		</DropdownMenu.Content>
	</DropdownMenu.Portal>
</DropdownMenu.Root>
