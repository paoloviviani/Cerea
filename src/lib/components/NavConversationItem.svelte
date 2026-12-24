<script lang="ts">
	import { holdChats } from "#lib/stores/chatFollow.ts";
	import { MENU_CONTENT, MENU_ITEM } from "#lib/components/overlay/styles.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { base } from "#lib/utils/base.ts";
	import { page } from "$app/state";
	import { goto, onNavigate } from "$app/navigation";
	import { tick } from "svelte";
	import { DropdownMenu } from "bits-ui";

	import LucideTrash from "~icons/lucide/trash-2";
	import LucidePencil from "~icons/lucide/pencil";
	import LucideEllipsis from "~icons/lucide/ellipsis";
	import LucideRefreshCw from "~icons/lucide/refresh-cw";
	import LucideFolderInput from "~icons/lucide/folder-input";
	import LucideArchive from "~icons/lucide/archive";
	import LucideClock from "~icons/lucide/clock";
	import type { ConvSidebar } from "#lib/types/ConvSidebar.ts";

	import EditConversationModal from "#lib/components/EditConversationModal.svelte";
	import DeleteConversationModal from "#lib/components/DeleteConversationModal.svelte";
	import MoveToProjectModal from "#lib/components/MoveToProjectModal.svelte";
	import { CHAT_DRAG_TYPE, chatDrag } from "#lib/stores/chatDrag.svelte.ts";
	import { requireAuthUser } from "#lib/utils/auth.ts";
	import { useArchiveConversation } from "#lib/utils/useArchiveConversation.ts";
	import { useActiveGenerationsStore } from "#lib/stores/activeGenerations.svelte.ts";
	import LucideFolder from "~icons/lucide/folder";
	import SessionMark from "./nav/SessionMark.svelte";
	import { markOfChat } from "#lib/stores/codeComputers.svelte.ts";
	import { requestReveal } from "#lib/stores/revealAsk.svelte.ts";

	const activeGenerations = useActiveGenerationsStore();
	const archiver = useArchiveConversation();

	interface Props {
		conv: ConvSidebar;
		readOnly?: true;
		ondeleteConversation?: (id: string) => void;
		oneditConversationTitle?: (payload: { id: string; title: string }) => void;
		/** Ask for the title to be written again; the caller shows the result. */
		onregenerateTitle?: (id: string) => void;
		/** The chat's project, shown where the list is not already inside it. */
		projectName?: string;
		/** The row is in the sidebar's date list (see `chatDrag`). */
		inList?: boolean;
	}

	let {
		conv,
		readOnly,
		ondeleteConversation,
		oneditConversationTitle,
		onregenerateTitle,
		projectName,
		inList = false,
	}: Props = $props();

	// What the coding-agent sessions this chat started ask of the user.
	const mark = $derived(markOfChat(conv.id.toString()));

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

	// A list that reordered under the field would take its focus, which saves the half-typed name.
	$effect(() => {
		if (inlineEditing) return holdChats();
	});

	async function startInlineEdit() {
		if (readOnly || requireAuthUser()) return;
		inlineTitle = conv.title;
		inlineCancelled = false;
		inlineEditing = true;
		await tick();
		inputEl?.focus();
		inputEl?.select();
	}

	// The first click of the double click that starts an edit also opens the chat, and the router takes
	// the focus away when that page arrives. That blur is not the user leaving: the edit stays, with
	// its focus and caret. Any other page that opens ends the edit, which saves it.
	let pageArriving = false;
	onNavigate(({ to, type }) => {
		if (!inlineEditing || document.activeElement !== inputEl) return;
		if (type !== "link" || to?.params?.id !== conv.id.toString()) return;
		const caret = [inputEl?.selectionStart ?? null, inputEl?.selectionEnd ?? null] as const;
		pageArriving = true;
		return () => {
			pageArriving = false;
			inputEl?.focus({ preventScroll: true });
			inputEl?.setSelectionRange(...caret);
		};
	});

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
		chatDrag.current = {
			id,
			title: conv.title,
			model: conv.model,
			projectId: conv.projectId,
			...(inList ? { fromList: true } : {}),
		};
		event.dataTransfer.setData(CHAT_DRAG_TYPE, id);
		event.dataTransfer.setData("text/plain", conv.title);
		event.dataTransfer.effectAllowed = "move";
	}}
	ondragend={() => (chatDrag.current = null)}
	class="group flex h-9 flex-none items-center gap-2 rounded-lg pr-1.5 pl-2.5 text-smd max-sm:h-10 sm:text-sm
		{conv.id === page.params.id
		? 'bg-selected font-medium text-ink'
		: 'text-ink-muted hover:bg-hover hover:text-ink'}"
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
			onblur={() => {
				if (!pageArriving) commitInlineEdit();
			}}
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
				} else if (mark === "needs-you" && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
					requestReveal(conv.id.toString());
				}
			}}
		>
			<span>{conv.title}</span>
		</a>

		{#if projectName}
			<span
				class="inline-flex max-w-[7rem] shrink-0 items-center gap-1 rounded-full bg-sunken px-1.5 text-xs leading-5 font-normal text-ink-faint"
				title={projectName}
				data-testid="conv-project"
			>
				<LucideFolder class="size-3 shrink-0" aria-hidden="true" />
				<!-- Beside a mark there is no room for both names and a title: the folder stays. -->
				<span class={mark ? "sr-only" : "truncate"}>{projectName}</span>
			</span>
		{/if}
		{#if mark}<SessionMark {mark} />{/if}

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
					class="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-faint hover:bg-selected hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden data-[state=open]:bg-selected data-[state=open]:text-ink md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100 {mark ||
					projectName
						? // A badge or mark sits at the row's edge until the menu is wanted.
							'md:-ml-2 md:w-0.5 md:group-hover:ml-0 md:group-hover:w-6 md:focus-visible:ml-0 md:focus-visible:w-6 md:data-[state=open]:ml-0 md:data-[state=open]:w-6 md:[@media(hover:none)]:ml-0 md:[@media(hover:none)]:w-6 md:[@media(hover:none)]:opacity-100'
						: ''}"
					aria-label={m["app.nav_item.actions"]()}
					title={m["app.nav_item.more_options"]()}
				>
					<LucideEllipsis class="size-4" />
				</DropdownMenu.Trigger>
				<DropdownMenu.Portal>
					<DropdownMenu.Content
						class={`${MENU_CONTENT} min-w-40`}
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
							class={MENU_ITEM}
							onSelect={() => {
								if (!target) captureTarget();
								renameOpen = true;
							}}
						>
							<LucidePencil class="size-4" />
							{m["app.nav_item.rename"]()}
						</DropdownMenu.Item>
						{#if onregenerateTitle && !(target?.titleByUser ?? conv.titleByUser)}
							<!-- Not offered on a title the user typed: that one is theirs, and the
							     server refuses it too. -->
							<DropdownMenu.Item
								class={MENU_ITEM}
								onSelect={() => onregenerateTitle(target?.id ?? conv.id.toString())}
								data-testid="conv-regenerate-title"
							>
								<LucideRefreshCw class="size-4" />
								{m["app.nav_item.regenerate_title"]()}
							</DropdownMenu.Item>
						{/if}
						{#if page.data.chatSchedulesEnabled === true}
							<DropdownMenu.Item
								class={MENU_ITEM}
								onSelect={() =>
									void goto(`${base}/tools/schedules?new=1&conversation=${target?.id ?? conv.id}`)}
								data-testid="conv-schedule"
							>
								<LucideClock class="size-4" />
								{m["app.nav_item.schedule"]()}
							</DropdownMenu.Item>
						{/if}
						<DropdownMenu.Item
							class={MENU_ITEM}
							onSelect={() => {
								if (!target) captureTarget();
								moveOpen = true;
							}}
						>
							<LucideFolderInput class="size-4" />
							{m["app.nav_item.move"]()}
						</DropdownMenu.Item>
						<DropdownMenu.Item
							class={MENU_ITEM}
							onSelect={() => {
								if (!target) captureTarget();
								if (target) void archiver.archive(target.id);
							}}
							data-testid="conv-archive"
						>
							<LucideArchive class="size-4" />
							{m["chat.archive.archive"]()}
						</DropdownMenu.Item>
						<DropdownMenu.Item
							class="{MENU_ITEM} text-danger data-highlighted:bg-danger-subtle"
							onSelect={() => {
								if (!target) captureTarget();
								deleteOpen = true;
							}}
						>
							<LucideTrash class="size-4" />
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
