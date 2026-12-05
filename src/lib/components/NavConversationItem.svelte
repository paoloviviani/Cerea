<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { base } from "$app/paths";
	import { page } from "$app/state";
	import { goto } from "$app/navigation";
	import { tick } from "svelte";
	import { DropdownMenu } from "bits-ui";

	import CarbonTrashCan from "~icons/carbon/trash-can";
	import CarbonEdit from "~icons/carbon/edit";
	import LucideEllipsis from "~icons/lucide/ellipsis";
	import LucideRefreshCw from "~icons/lucide/refresh-cw";
	import LucideFolderInput from "~icons/lucide/folder-input";
	import LucideArchive from "~icons/lucide/archive";
	import CarbonTime from "~icons/carbon/time";
	import type { ConvSidebar } from "$lib/types/ConvSidebar";

	import EditConversationModal from "$lib/components/EditConversationModal.svelte";
	import DeleteConversationModal from "$lib/components/DeleteConversationModal.svelte";
	import MoveToProjectModal from "$lib/components/MoveToProjectModal.svelte";
	import { CHAT_DRAG_TYPE, chatDrag } from "$lib/stores/chatDrag.svelte";
	import { requireAuthUser } from "$lib/utils/auth";
	import { useArchiveConversation } from "$lib/utils/useArchiveConversation";
	import { useActiveGenerationsStore } from "$lib/stores/activeGenerations.svelte";

	const activeGenerations = useActiveGenerationsStore();
	const archiver = useArchiveConversation();

	interface Props {
		conv: ConvSidebar;
		readOnly?: true;
		ondeleteConversation?: (id: string) => void;
		oneditConversationTitle?: (payload: { id: string; title: string }) => void;
		/** Ask for the title to be written again; the caller shows the result. */
		onregenerateTitle?: (id: string) => void;
	}

	let { conv, readOnly, ondeleteConversation, oneditConversationTitle, onregenerateTitle }: Props =
		$props();

	/**
	 * The chat the row's menu was opened on, captured when it opens: every
	 * action (rename, move, schedule, delete) and the delete confirmation act
	 * on this id and show this title, never on whatever `conv` is by the time
	 * the click lands (the list can re-sort under an open menu).
	 */
	let target = $state<{
		id: string;
		title: string;
		model: ConvSidebar["model"];
		updatedAt: ConvSidebar["updatedAt"];
		lastActivityAt: ConvSidebar["lastActivityAt"];
		projectId: ConvSidebar["projectId"];
		titleByUser: ConvSidebar["titleByUser"];
	} | null>(null);

	function captureTarget() {
		target = {
			id: conv.id.toString(),
			title: conv.title,
			model: conv.model,
			updatedAt: conv.updatedAt,
			lastActivityAt: conv.lastActivityAt,
			projectId: conv.projectId,
			titleByUser: conv.titleByUser,
		};
	}

	let deleteOpen = $state(false);
	let renameOpen = $state(false);
	let moveOpen = $state(false);
	let isMenuOpen = $state(false);
	let inlineEditing = $state(false);
	let inlineCancelled = $state(false);
	let inlineTitle = $state("");
	let inputEl: HTMLInputElement | undefined = $state();

	async function startInlineEdit() {
		if (readOnly || requireAuthUser()) return;
		inlineTitle = conv.title;
		inlineCancelled = false;
		inlineEditing = true;
		await tick();
		inputEl?.focus();
		inputEl?.select();
	}

	function commitInlineEdit() {
		if (!inlineEditing || inlineCancelled) return;
		const trimmed = inlineTitle.trim();
		inlineEditing = false;
		if (trimmed && trimmed !== conv.title) {
			oneditConversationTitle?.({ id: conv.id.toString(), title: trimmed });
		}
	}

	function cancelInlineEdit() {
		inlineCancelled = true;
		inlineEditing = false;
	}
</script>

<div
	role="presentation"
	draggable={!readOnly && !inlineEditing}
	ondragstart={(event) => {
		if (readOnly || !event.dataTransfer) return;
		const id = conv.id.toString();
		chatDrag.current = { id, title: conv.title, model: conv.model, projectId: conv.projectId };
		event.dataTransfer.setData(CHAT_DRAG_TYPE, id);
		event.dataTransfer.setData("text/plain", conv.title);
		event.dataTransfer.effectAllowed = "move";
	}}
	ondragend={() => (chatDrag.current = null)}
	class="group flex h-8 flex-none items-center gap-1.5 rounded-lg pr-1.5 pl-2 text-smd max-sm:h-9 sm:text-sm
		{conv.id === page.params.id
		? 'bg-accent-subtle font-medium text-accent'
		: 'text-ink-muted hover:bg-gray-100 dark:hover:bg-gray-700'}"
>
	{#if activeGenerations.has(conv.id)}
		<span
			class="size-1.5 flex-none animate-pulse rounded-full bg-blue-500 dark:bg-blue-400"
			title={m["app.nav_item.generating"]()}
			aria-label={m["app.nav_item.generating_label"]()}
		></span>
	{/if}
	{#if conv.unread && conv.id !== page.params.id}
		<span
			class="size-1.5 flex-none rounded-full bg-accent-solid"
			title={m["app.nav_item.unread"]()}
			aria-label={m["app.nav_item.unread"]()}
			data-testid="unread-dot"
		></span>
	{/if}
	{#if inlineEditing}
		<input
			bind:this={inputEl}
			type="text"
			value={inlineTitle}
			oninput={(e) => (inlineTitle = (e.currentTarget as HTMLInputElement).value)}
			onkeydown={(e) => {
				if (e.key === "Enter") {
					e.preventDefault();
					commitInlineEdit();
				} else if (e.key === "Escape") {
					e.preventDefault();
					cancelInlineEdit();
				}
			}}
			onblur={commitInlineEdit}
			class="my-0 h-full min-w-0 flex-1 truncate border-none bg-transparent p-0 text-inherit outline-hidden first-letter:uppercase focus:ring-0"
		/>
	{:else}
		<a
			data-sveltekit-noscroll
			data-sveltekit-preload-data="tap"
			href="{base}/conversation/{conv.id}"
			class="min-w-0 flex-1 truncate py-2 first-letter:uppercase"
			onclick={(e) => {
				if (e.detail >= 2) {
					e.preventDefault();
					startInlineEdit();
				}
			}}
		>
			<span>{conv.title}</span>
		</a>

		{#if !readOnly}
			<DropdownMenu.Root
				bind:open={isMenuOpen}
				onOpenChange={(open) => {
					if (open && requireAuthUser()) {
						isMenuOpen = false;
						return;
					}
					if (open) captureTarget();
					isMenuOpen = open;
				}}
			>
				<DropdownMenu.Trigger
					class="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-gray-400 hover:bg-gray-200 hover:text-gray-600 data-[state=open]:bg-gray-200 data-[state=open]:text-gray-600 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100 dark:hover:bg-gray-600 dark:hover:text-gray-200 dark:data-[state=open]:bg-gray-600 dark:data-[state=open]:text-gray-200"
					aria-label={m["app.nav_item.actions"]()}
					title={m["app.nav_item.more_options"]()}
				>
					<LucideEllipsis class="text-sm" />
				</DropdownMenu.Trigger>
				<DropdownMenu.Portal>
					<DropdownMenu.Content
						class="z-50 min-w-36 rounded-xl border border-gray-200 bg-white/95 p-1 text-gray-800 shadow-lg backdrop-blur-sm dark:border-gray-700/60 dark:bg-gray-800/95 dark:text-gray-100"
						side="bottom"
						align="end"
						sideOffset={4}
						// No body lock (pointer-events: none, overflow: hidden) while open: bits-ui puts it on <body>
						// and takes it off in a later timer, so a row that goes while its menu is open can leave the
						// whole window unclickable (C239). The menu closes on an outside press by itself.
						preventScroll={false}
						trapFocus={false}
						onCloseAutoFocus={(e) => e.preventDefault()}
						interactOutsideBehavior="defer-otherwise-close"
					>
						<DropdownMenu.Item
							class="flex h-9 items-center gap-2 rounded-md px-2 text-sm text-gray-700 select-none focus-visible:outline-hidden data-highlighted:bg-gray-100 sm:h-8 dark:text-gray-200 dark:data-highlighted:bg-white/10"
							onSelect={() => {
								if (!target) captureTarget();
								renameOpen = true;
							}}
						>
							<CarbonEdit class="size-4 opacity-90 dark:opacity-80" />
							{m["app.nav_item.rename"]()}
						</DropdownMenu.Item>
						{#if onregenerateTitle && !(target?.titleByUser ?? conv.titleByUser)}
							<!-- Not offered on a title the user typed: that one is theirs, and the
							     server refuses it too. -->
							<DropdownMenu.Item
								class="flex h-9 items-center gap-2 rounded-md px-2 text-sm text-gray-700 select-none focus-visible:outline-hidden data-highlighted:bg-gray-100 sm:h-8 dark:text-gray-200 dark:data-highlighted:bg-white/10"
								onSelect={() => onregenerateTitle(target?.id ?? conv.id.toString())}
								data-testid="conv-regenerate-title"
							>
								<LucideRefreshCw class="size-4 opacity-90 dark:opacity-80" />
								{m["app.nav_item.regenerate_title"]()}
							</DropdownMenu.Item>
						{/if}
						{#if page.data.chatSchedulesEnabled === true}
							<DropdownMenu.Item
								class="flex h-9 items-center gap-2 rounded-md px-2 text-sm text-gray-700 select-none focus-visible:outline-hidden data-highlighted:bg-gray-100 sm:h-8 dark:text-gray-200 dark:data-highlighted:bg-white/10"
								onSelect={() =>
									void goto(`${base}/tools/schedules?new=1&conversation=${target?.id ?? conv.id}`)}
								data-testid="conv-schedule"
							>
								<CarbonTime class="size-4 opacity-90 dark:opacity-80" />
								{m["app.nav_item.schedule"]()}
							</DropdownMenu.Item>
						{/if}
						<DropdownMenu.Item
							class="flex h-9 items-center gap-2 rounded-md px-2 text-sm text-gray-700 select-none focus-visible:outline-hidden data-highlighted:bg-gray-100 sm:h-8 dark:text-gray-200 dark:data-highlighted:bg-white/10"
							onSelect={() => {
								if (!target) captureTarget();
								moveOpen = true;
							}}
						>
							<LucideFolderInput class="size-4 opacity-90 dark:opacity-80" />
							{m["app.nav_item.move"]()}
						</DropdownMenu.Item>
						<DropdownMenu.Item
							class="flex h-9 items-center gap-2 rounded-md px-2 text-sm text-gray-700 select-none focus-visible:outline-hidden data-highlighted:bg-gray-100 sm:h-8 dark:text-gray-200 dark:data-highlighted:bg-white/10"
							onSelect={() => {
								if (!target) captureTarget();
								if (target) void archiver.archive(target.id);
							}}
							data-testid="conv-archive"
						>
							<LucideArchive class="size-4 opacity-90 dark:opacity-80" />
							{m["chat.archive.archive"]()}
						</DropdownMenu.Item>
						<DropdownMenu.Item
							class="flex h-9 items-center gap-2 rounded-md px-2 text-sm text-red-500 select-none focus-visible:outline-hidden data-highlighted:bg-red-50 data-highlighted:text-red-600 sm:h-8 dark:text-red-400 dark:data-highlighted:bg-red-500/10 dark:data-highlighted:text-red-400"
							onSelect={() => {
								if (!target) captureTarget();
								deleteOpen = true;
							}}
						>
							<CarbonTrashCan class="size-4 opacity-90 dark:opacity-80" />
							{m["app.nav_item.delete"]()}
						</DropdownMenu.Item>
					</DropdownMenu.Content>
				</DropdownMenu.Portal>
			</DropdownMenu.Root>
		{/if}
	{/if}
</div>

<!-- Edit title modal -->
{#if renameOpen && target}
	<EditConversationModal
		open={renameOpen}
		title={target.title}
		onclose={() => (renameOpen = false)}
		onsave={(payload) => {
			renameOpen = false;
			if (target) oneditConversationTitle?.({ id: target.id, title: payload.title });
		}}
	/>
{/if}

<!-- Move to project picker -->
{#if moveOpen && target}
	<MoveToProjectModal
		chat={{
			id: target.id,
			title: target.title,
			model: target.model,
			updatedAt: target.updatedAt,
			lastActivityAt: target.lastActivityAt,
			projectId: target.projectId,
		}}
		onclose={() => (moveOpen = false)}
	/>
{/if}

<!-- Delete confirmation modal: the chat the menu was opened on, by id and title. -->
{#if deleteOpen && target}
	<DeleteConversationModal
		open={deleteOpen}
		title={target.title}
		onclose={() => (deleteOpen = false)}
		ondelete={() => {
			deleteOpen = false;
			if (target) ondeleteConversation?.(target.id);
		}}
	/>
{/if}
