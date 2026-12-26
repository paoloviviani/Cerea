<!--
	The `⋯` on a chat row outside the sidebar (the Chats list, a project's
	chats): "Move to project…", "Remove from project" where the chat is in one
	and the caller may take it out, and "Archive" and "Unarchive" where the caller owns the chat, and "Delete" where
	the caller may delete the chat. Always drawn, for the same reason the sidebar's own `⋯` is on
	touch screens: there is no hover there.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { DropdownMenu } from "bits-ui";
	import LucideEllipsis from "~icons/lucide/ellipsis";
	import LucideFolderInput from "~icons/lucide/folder-input";
	import LucideFolderMinus from "~icons/lucide/folder-minus";
	import LucideArchive from "~icons/lucide/archive";
	import LucideArchiveRestore from "~icons/lucide/archive-restore";
	import LucideTrash2 from "~icons/lucide/trash-2";

	interface Props {
		/** The chat's title, for screen readers. */
		label: string;
		/** Given, "Move to project…" is offered and calls this. */
		onmove?: () => void;
		/** Given, "Remove from project" is offered and calls this. */
		onremove?: () => void;
		/** Given, "Archive" is offered and calls this. It takes effect at once. */
		onarchive?: () => void;
		/** Given, "Unarchive" is offered and calls this (the Archived tab's rows). */
		onunarchive?: () => void;
		/** Given, "Delete" is offered and calls this. The caller confirms. */
		ondelete?: () => void;
	}

	let { label, onmove, onremove, onarchive, onunarchive, ondelete }: Props = $props();

	const ITEM =
		"flex h-9 items-center gap-2 rounded-md px-2 text-sm text-ink-muted select-none focus-visible:outline-hidden data-highlighted:bg-sunken sm:h-8 dark:data-highlighted:bg-white/10";
	// The tint is the sidebar row menu's delete item's (NavConversationItem).
	const DELETE_ITEM =
		"flex h-9 items-center gap-2 rounded-md px-2 text-sm text-danger select-none focus-visible:outline-hidden data-highlighted:bg-danger-subtle data-highlighted:text-danger sm:h-8";
</script>

<DropdownMenu.Root>
	<DropdownMenu.Trigger
		class="flex size-8 shrink-0 items-center justify-center rounded-md text-ink-faint hover:bg-hover hover:text-ink-muted data-[state=open]:bg-hover data-[state=open]:text-ink-muted"
		aria-label={m["app.move_menu.actions_for"]({ label })}
		title={m["app.move_menu.more_options"]()}
	>
		<LucideEllipsis class="size-4" />
	</DropdownMenu.Trigger>
	<DropdownMenu.Portal>
		<DropdownMenu.Content
			class="app-menu z-50 min-w-44 rounded-lg border border-line bg-raised p-1 text-ink shadow-md"
			side="bottom"
			align="end"
			sideOffset={4}
			// No body lock (pointer-events: none, overflow: hidden) while open: bits-ui puts it on <body>
			// and takes it off in a later timer, so a row that goes while its menu is open can leave the
			// whole window unclickable (C239). The menu closes on an outside press by itself.
			preventScroll={false}
			trapFocus={false}
			onCloseAutoFocus={(e) => e.preventDefault()}
		>
			{#if onmove}
				<DropdownMenu.Item class={ITEM} onSelect={onmove}>
					<LucideFolderInput class="size-4 opacity-90 dark:opacity-80" />
					{m["app.move_menu.move"]()}
				</DropdownMenu.Item>
			{/if}
			{#if onremove}
				<DropdownMenu.Item class={ITEM} onSelect={onremove}>
					<LucideFolderMinus class="size-4 opacity-90 dark:opacity-80" />
					{m["app.move_menu.remove"]()}
				</DropdownMenu.Item>
			{/if}
			{#if onarchive}
				<DropdownMenu.Item class={ITEM} onSelect={onarchive} data-testid="menu-archive">
					<LucideArchive class="size-4 opacity-90 dark:opacity-80" />
					{m["chat.archive.archive"]()}
				</DropdownMenu.Item>
			{/if}
			{#if onunarchive}
				<DropdownMenu.Item class={ITEM} onSelect={onunarchive} data-testid="menu-unarchive">
					<LucideArchiveRestore class="size-4 opacity-90 dark:opacity-80" />
					{m["chat.archive.unarchive"]()}
				</DropdownMenu.Item>
			{/if}
			{#if ondelete}
				<DropdownMenu.Item class={DELETE_ITEM} onSelect={ondelete}>
					<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
					{m["app.nav_item.delete"]()}
				</DropdownMenu.Item>
			{/if}
		</DropdownMenu.Content>
	</DropdownMenu.Portal>
</DropdownMenu.Root>
