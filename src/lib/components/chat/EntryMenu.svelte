<!--
	The "..." of a helper or background task in In this chat: Archive (or Unarchive) and Delete,
	drawn like an agent session's. Archiving can be undone from the same panel, so it does not ask;
	deleting does, and a refusal stays in the dialog. Shown only once the entry has finished.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import RowMenu from "#lib/components/nav/RowMenu.svelte";
	import CodeConfirmDialog from "#lib/components/code/CodeConfirmDialog.svelte";
	import LucideArchive from "~icons/lucide/archive";
	import LucideArchiveRestore from "~icons/lucide/archive-restore";
	import LucideTrash2 from "~icons/lucide/trash-2";

	interface Props {
		/** The entry's title: names the menu and the question. */
		title: string;
		archived?: boolean;
		/** The question's heading and button, and what is lost and what stays. */
		deleteLabel: string;
		deleteMessage: string;
		onarchive: (archived: boolean) => void;
		/** Resolves once it is deleted; a rejection's message is shown in the dialog. */
		ondelete: () => Promise<void>;
	}
	let {
		title,
		archived = false,
		deleteLabel,
		deleteMessage,
		onarchive,
		ondelete,
	}: Props = $props();

	let confirming = $state(false);
	const ITEM =
		"flex h-8 w-full items-center gap-2 px-3 text-left text-sm whitespace-nowrap hover:bg-hover";
</script>

<RowMenu label={title}>
	{#snippet children(close)}
		<button
			type="button"
			role="menuitem"
			data-testid="entry-archive"
			onclick={() => {
				close();
				onarchive(!archived);
			}}
			class="{ITEM} text-ink-muted"
		>
			{#if archived}
				<LucideArchiveRestore class="size-3.5" />
				{m["chat.archive.unarchive"]()}
			{:else}
				<LucideArchive class="size-3.5" />
				{m["chat.archive.archive"]()}
			{/if}
		</button>
		<button
			type="button"
			role="menuitem"
			data-testid="entry-delete"
			onclick={() => {
				close();
				confirming = true;
			}}
			class="{ITEM} text-danger"
		>
			<LucideTrash2 class="size-3.5" />
			{m["code.nav.delete"]()}
		</button>
	{/snippet}
</RowMenu>

{#if confirming}
	<CodeConfirmDialog
		title={deleteLabel}
		target={title}
		message={deleteMessage}
		confirmLabel={deleteLabel}
		busyLabel={m["code.nav.deleting"]()}
		onconfirm={ondelete}
		onclose={() => (confirming = false)}
	/>
{/if}
