<!--
	All of the signed-in person's chats, as the `/chats` page, in the same shape
	as the projects list: a header, a tinted strip, then cards.

	The sidebar's list is the latest ones, grouped by day, loaded as it scrolls.
	This is the "find anything" list: **every** chat, project chats included
	(marked with their project), newest first, filtered on the server —
	`GET /api/v3/conversations?q=` — so a chat from last year is found without
	scrolling to it. Titles match as you type; message text is searched too
	(`content`) once the words are finished: the input ends with a space, Enter
	is pressed, or typing pauses for a moment. Those rows show a snippet.

	The search box has focus when the page opens, filters as you type (after a
	short pause, so a word is one request and not five), and ignores case and
	accents. More rows load as the end of the list scrolls into view.

	Loads in `onMount`: this renders as a page, and a page body runs on the
	server, where a relative fetch has no origin.
-->
<script lang="ts">
	import { deleteChat as removeConversation, listChats } from "#lib/utils/chatApi.ts";
	import { errorSentence } from "#lib/utils/apiV3Sentence.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { onMount, tick, untrack } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { page } from "$app/state";
	import { MAX_TITLE_QUERY_LENGTH } from "#lib/constants/pagination.ts";
	import { formatRelativeTime } from "#lib/utils/relativeTime.ts";
	import { formatDateTime } from "#lib/i18n/format.ts";
	import { FULL_DATE_TIME } from "#lib/i18n/dateOptions.ts";
	import { listProjects } from "#lib/utils/projectsApi.ts";
	import ChatSnippet from "./ChatSnippet.svelte";
	import ArtifactsList from "#lib/components/artifacts/ArtifactsList.svelte";
	import LucideShapes from "~icons/lucide/shapes";
	import LucideArchive from "~icons/lucide/archive";
	import InfiniteScroll from "#lib/components/InfiniteScroll.svelte";
	import * as s from "#lib/components/overlay/styles.ts";
	import LucidePlus from "~icons/lucide/plus";
	import LucideMessageSquare from "~icons/lucide/message-square";
	import LucideX from "~icons/lucide/x";
	import LucideSearch from "~icons/lucide/search";
	import LucideFolderOpen from "~icons/lucide/folder-open";
	import MoveMenu from "#lib/components/MoveMenu.svelte";
	import MoveToProjectModal from "#lib/components/MoveToProjectModal.svelte";
	import DeleteConversationModal from "#lib/components/DeleteConversationModal.svelte";
	import BulkDeleteModal from "#lib/components/BulkDeleteModal.svelte";
	import SelectionBar from "#lib/components/SelectionBar.svelte";
	import LucideListChecks from "~icons/lucide/list-checks";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import { useMoveConversation } from "#lib/utils/useMoveConversation.ts";
	import { useArchiveConversation } from "#lib/utils/useArchiveConversation.ts";
	import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
	import { useNotificationsStore } from "#lib/stores/notifications.svelte.ts";
	import { chatDeleted, chatsDeleted } from "#lib/stores/chatSync.ts";
	import { chatsHeld, mayBeLate, onChatChanges, type ChatChanges } from "#lib/stores/chatFollow.ts";
	import { headLimit, archivedEarlier, mergeHead } from "#lib/utils/mergeHead.ts";
	import { reconcileById } from "#lib/utils/reconcileById.ts";
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonRows from "#lib/components/skeleton/SkeletonRows.svelte";
	import Skeleton from "#lib/components/skeleton/Skeleton.svelte";

	interface ChatRow {
		id: { toString(): string } | string;
		title: string;
		model?: string;
		updatedAt: Date;
		/** When the user last talked in it; the list shows this, not `updatedAt`. */
		lastActivityAt?: Date;
		/** When it was archived: the order of the Archived list. */
		archivedAt?: Date;
		projectId?: string;
		/** Set when the chat was found by what was said in it. */
		snippet?: { text: string; spans: [number, number][]; from: "user" | "assistant" };
	}

	const moveConversation = useMoveConversation();
	const archiver = useArchiveConversation();
	const convsStore = useConversationsStore();
	const toasts = useNotificationsStore();
	let moving = $state<ChatRow | null>(null);
	let deleting = $state<ChatRow | null>(null);

	/** Keep the row's project badge true after a move, without a reload. */
	function moved(row: ChatRow, to: { id: string; name: string } | null) {
		rows = rows.map((entry) =>
			String(entry.id) === String(row.id) ? { ...entry, projectId: to?.id } : entry
		);
		if (to) projectNames = { ...projectNames, [to.id]: to.name };
	}

	/** Archive the row's chat: it leaves this list at once. */
	async function archiveChat(row: ChatRow) {
		if (await archiver.archive(String(row.id))) {
			rows = rows.filter((entry) => String(entry.id) !== String(row.id));
		}
	}

	/** Unarchive the row's chat: it leaves the Archived tab and rejoins the sidebar. */
	async function unarchiveChat(row: ChatRow) {
		if (await archiver.unarchive(String(row.id))) {
			rows = rows.filter((entry) => String(entry.id) !== String(row.id));
		}
	}

	/**
	 * Delete the row's chat, the way the sidebar's row menu deletes: the same
	 * confirmation modal and the same endpoint. The row goes once the server
	 * has agreed; the sidebar's flat list and the Projects tree are told.
	 */
	async function deleteChat(row: ChatRow) {
		try {
			await removeConversation(String(row.id));
			rows = rows.filter((entry) => String(entry.id) !== String(row.id));
			chatDeleted(convsStore, String(row.id));
		} catch (err) {
			console.error(err);
			toasts?.pushMessage(m["nav.projects.delete_chat_failed"](), "error");
		}
	}

	/**
	 * Selecting several chats: "Select" in the strip turns the rows into
	 * checkboxes, and the bar offers Archive (or Unarchive) and Delete for the
	 * ones ticked. The same requests as the row menu, one per chat. A new
	 * search or tab empties the selection, so nothing is ticked out of sight.
	 */
	let selecting = $state(false);
	let selected = $state<Record<string, true>>({});
	let bulkBusy = $state(false);
	let confirmingBulkDelete = $state(false);
	const selectedIds = $derived(Object.keys(selected));

	function stopSelecting() {
		selecting = false;
		selected = {};
	}
	function toggle(id: string) {
		if (selected[id]) {
			selected = Object.fromEntries(
				Object.entries(selected).filter(([key]) => key !== id)
			) as Record<string, true>;
		} else selected = { ...selected, [id]: true };
	}
	function selectAll() {
		selected = Object.fromEntries(rows.map((row) => [String(row.id), true as const]));
	}
	/** Keep the failures selected, so a retry is one click. */
	function afterBulk(done: string[], failed: string[]) {
		const gone = new Set(done);
		rows = rows.filter((entry) => !gone.has(String(entry.id)));
		selected = Object.fromEntries(failed.map((id) => [id, true as const]));
		if (failed.length > 0) {
			toasts?.pushMessage(m["select.chats.failed"]({ count: failed.length }), "error");
		} else if (selecting) {
			stopSelecting();
		}
	}

	async function archiveSelected() {
		bulkBusy = true;
		try {
			const result = archivedTab
				? await archiver.unarchiveMany(selectedIds)
				: await archiver.archiveMany(selectedIds);
			if (result.done.length > 0) {
				toasts?.pushMessage(
					archivedTab
						? m["select.chats.unarchived"]({ count: result.done.length })
						: m["select.chats.archived"]({ count: result.done.length })
				);
			}
			afterBulk(result.done, result.failed);
		} finally {
			bulkBusy = false;
		}
	}

	async function deleteSelected() {
		const done: string[] = [];
		const failed: string[] = [];
		for (const id of selectedIds) {
			try {
				await removeConversation(id);
				done.push(id);
			} catch (err) {
				console.error(err);
				failed.push(id);
			}
		}
		chatsDeleted(convsStore, done);
		if (done.length > 0) {
			toasts?.pushMessage(m["select.chats.deleted"]({ count: done.length }));
		}
		afterBulk(done, failed);
	}

	let input = $state("");
	/** What the list is currently filtered by: `input`, after the pause. */
	let query = $state("");
	let rows = $state<ChatRow[]>([]);
	let hasMore = $state(false);
	let loading = $state(true);
	let failure = $state<string | null>(null);
	/** The first load only: a page of more rows or a refresh keeps the rows on screen. */
	const sk = delayedLoading(() => loading && rows.length === 0);
	let projectNames = $state<Record<string, string>>({});
	let searchEl: HTMLInputElement | undefined = $state();

	let namesReady: Promise<unknown> | undefined;
	let cursor: string | null = null;
	/** Bumped on every new search, so a slow answer to an old one is dropped. */
	let generation = 0;
	let debounce: ReturnType<typeof setTimeout> | undefined;
	let idle: ReturnType<typeof setTimeout> | undefined;
	/** Whether the current `query` also searches message text. */
	let withContent = false;

	const models = $derived(
		new Map<string, string>(
			((page.data.models ?? []) as { id: string; displayName?: string; name?: string }[]).map(
				(model) => [model.id, model.displayName ?? model.name ?? model.id]
			)
		)
	);
	// A model that has since been removed is not in the list: say so rather than
	// showing its raw id.
	const modelName = (id?: string) => (id ? (models.get(id) ?? m["chats.model_gone"]()) : "");

	/**
	 * The tab and the address are one thing, as on the project page:
	 * `?tab=artifacts` shows the artifacts of the chats that are in no
	 * project (those of archived chats included); `?tab=archived` lists the
	 * archived chats; anything else is the list of chats.
	 */
	const TABS = [
		{ key: "chats", label: m["chat.list.tab.chats"] },
		{ key: "artifacts", label: m["chat.list.tab.artifacts"] },
		{ key: "archived", label: m["chat.list.tab.archived"] },
	] as const;
	const tab = $derived(
		(["artifacts", "archived"] as const).find((key) => page.url.searchParams.get("tab") === key) ??
			"chats"
	);
	const archivedTab = $derived(tab === "archived");

	const searching = $derived(query.trim() !== "");

	/**
	 * How long the rows wait for the project names. Past it the rows appear with the plain
	 * "Project" badge, and the names fill every badge in one update whenever they arrive.
	 */
	const NAMES_WAIT_MS = 1500;
	let namesGaveUp = false;

	/**
	 * Names for the project badge, fetched once, by whichever load runs first. A project that is
	 * not in the answer (or a failed request) is badged as just "Project" rather than blocking.
	 */
	function ensureNames(): Promise<unknown> {
		namesReady ??= listProjects({ signal: AbortSignal.timeout(15_000) })
			.then((projects) => {
				projectNames = Object.fromEntries(projects.map((project) => [project.id, project.name]));
			})
			.catch(() => undefined);
		return namesReady;
	}

	async function load(reset: boolean) {
		if (reset) {
			selected = {};
			generation++;
			cursor = null;
			loading = true;
		}
		const mine = generation;
		const asked = cursor;
		const names = ensureNames();
		try {
			const result = await listChats({
				cursor: asked,
				archived: archivedTab,
				q: query.trim(),
				content: withContent,
			});
			// The project badges' names arrive from a second request: reveal the rows only once
			// both are in, so a badge never says "Project" and then changes to the name.
			if (!namesGaveUp) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const capped = new Promise<"cap">((resolve) => {
					timer = setTimeout(() => resolve("cap"), NAMES_WAIT_MS);
				});
				if ((await Promise.race([names, capped])) === "cap") namesGaveUp = true;
				clearTimeout(timer);
			}
			if (mine !== generation) return;
			rows = reset ? result.chats : [...rows, ...result.chats];
			hasMore = result.nextCursor !== null;
			cursor = result.nextCursor;
			failure = null;
		} catch (err) {
			if (mine !== generation) return;
			failure = errorSentence(err, m["chat.list.load_failed"]());
			hasMore = false;
		} finally {
			if (mine === generation) loading = false;
		}
	}

	/** Chats changed elsewhere. False: the list moved on meanwhile, so try again. */
	async function follow({ reset, changes }: ChatChanges): Promise<boolean | "failed"> {
		if (loading) return false;
		// What leaves this list goes at once; anything else is read.
		const leaves = ["deleted", archivedTab ? "unarchived" : "archived"];
		const gone = new Set<string>();
		let read = reset;
		for (const [id, kinds] of changes) {
			const late = !archivedTab && kinds.has("archived") && !kinds.has("deleted") && mayBeLate(id);
			if (late) read = true;
			else if (leaves.some((kind) => kinds.has(kind))) gone.add(id);
			if ([...kinds].some((kind) => !leaves.includes(kind) && kind !== "deleted")) read = true;
		}
		if (rows.some((row) => gone.has(String(row.id)))) {
			rows = rows.filter((row) => !gone.has(String(row.id)));
		}
		dropSelectedUnlisted();
		// A search deeper than one read can cover is left as it is.
		if (!read || (searching && rows.length > 100)) return true;
		const mine = generation;
		const before = rows;
		let result: Awaited<ReturnType<typeof listChats>>;
		try {
			result = await listChats({
				archived: archivedTab,
				q: query.trim(),
				content: withContent,
				limit: headLimit(rows.length),
			});
		} catch {
			// The list stays, and is read again shortly.
			return "failed";
		}
		if (mine !== generation) return true;
		if (rows !== before || loading || chatsHeld()) return false;
		// A search is in an order of its own: the fresh read replaces it. The other lists keep
		// what was paged in below it, each by its own order.
		const merged = searching
			? {
					rows: reconcileById(
						rows as (ChatRow & { id: string })[],
						result.chats as (ChatRow & { id: string })[]
					) as ChatRow[],
					nextCursor: result.nextCursor,
				}
			: mergeHead<ChatRow>(
					rows,
					cursor,
					{ chats: result.chats, nextCursor: result.nextCursor },
					archivedTab ? archivedEarlier : undefined
				);
		if (merged.rows !== rows) rows = merged.rows;
		cursor = merged.nextCursor;
		hasMore = cursor !== null;
		failure = null;
		dropSelectedUnlisted();
		if (rows.some((row) => row.projectId && !(row.projectId in projectNames))) {
			namesReady = undefined;
			void ensureNames();
		}
		return true;
	}

	function dropSelectedUnlisted() {
		const listed = new Set(rows.map((row) => String(row.id)));
		if (selectedIds.every((id) => listed.has(id))) return;
		selected = Object.fromEntries(
			selectedIds.filter((id) => listed.has(id)).map((id) => [id, true as const])
		);
	}

	/** The end of the list came into view; the observer repeats until it leaves. */
	function more() {
		if (hasMore && !loading) {
			loading = true;
			void load(false);
		}
	}

	/** Search for `input`, with message text when `content`; a repeat is not sent again. */
	function run(content: boolean) {
		const wanted = content && /[\p{L}\p{N}]{2}/u.test(input);
		if (input.trim() === query.trim() && wanted === withContent) return;
		query = input;
		withContent = wanted;
		void load(true);
	}

	function onInput() {
		clearTimeout(debounce);
		clearTimeout(idle);
		// Titles as you type; message text once a word is finished.
		debounce = setTimeout(() => run(/\s$/.test(input)), 250);
		idle = setTimeout(() => run(true), 900);
	}

	async function clear() {
		clearTimeout(debounce);
		clearTimeout(idle);
		input = "";
		if (query !== "") {
			query = "";
			withContent = false;
			void load(true);
		}
		await tick();
		searchEl?.focus();
	}

	// Chats and Archived share the list and the search box; switching between
	// them starts a fresh, empty search (the first run is `onMount`'s).
	let listedTab = untrack(() => tab);
	$effect(() => {
		const current = tab;
		// The Artifacts tab keeps the list as it was: coming back is not a change.
		if (current === "artifacts" || current === listedTab) return;
		listedTab = current;
		stopSelecting();
		clearTimeout(debounce);
		clearTimeout(idle);
		input = "";
		query = "";
		withContent = false;
		rows = [];
		void load(true);
	});

	onMount(() => {
		searchEl?.focus();
		void load(true);
		const stopFollowing = onChatChanges(follow);
		return () => {
			stopFollowing();
			clearTimeout(debounce);
			clearTimeout(idle);
		};
	});
</script>

{#if moving}
	<MoveToProjectModal
		chat={{
			id: String(moving.id),
			title: moving.title,
			model: moving.model,
			updatedAt: moving.updatedAt,
			lastActivityAt: moving.lastActivityAt,
			projectId: moving.projectId,
		}}
		onclose={() => (moving = null)}
		onmoved={(to) => moving && moved(moving, to)}
	/>
{/if}

{#if deleting}
	<DeleteConversationModal
		open={true}
		title={deleting.title}
		onclose={() => (deleting = null)}
		ondelete={() => {
			const target = deleting;
			deleting = null;
			if (target) void deleteChat(target);
		}}
	/>
{/if}

{#if confirmingBulkDelete}
	<BulkDeleteModal
		title={m["select.chats.delete_title"]({ count: selectedIds.length })}
		body={m["select.chats.delete_body"]({ count: selectedIds.length })}
		onclose={() => (confirmingBulkDelete = false)}
		ondelete={deleteSelected}
	/>
{/if}

<div class="mx-auto flex h-full min-h-0 w-full max-w-4xl flex-col gap-4 p-4 sm:p-6">
	<header>
		<h1 class="text-xl font-semibold text-ink">{m["chat.list.title"]()}</h1>
		<p class={s.SUBTITLE}>
			{archivedTab ? m["chat.list.archived_subtitle"]() : m["chat.list.subtitle"]()}
		</p>
	</header>

	<nav
		aria-label={m["chat.list.tabs_label"]()}
		class="flex flex-wrap gap-0.5 border-b border-line sm:gap-1"
	>
		{#each TABS as t (t.key)}
			{@const active = tab === t.key}
			<a
				href={t.key === "chats" ? `${base}/chats` : `${base}/chats?tab=${t.key}`}
				aria-current={active ? "page" : undefined}
				class="flex items-center gap-1 rounded-t-lg border-b-2 px-2 py-1.5 text-xs font-medium transition-colors sm:gap-1.5 sm:px-3 sm:py-2 sm:text-sm {active
					? 'border-accent text-accent'
					: 'border-transparent text-ink-muted hover:text-ink'}"
			>
				{#if t.key === "chats"}
					<LucideMessageSquare class="size-3.5 sm:size-4" />
				{:else if t.key === "archived"}
					<LucideArchive class="size-3.5 sm:size-4" />
				{:else}
					<LucideShapes class="size-3.5 sm:size-4" />
				{/if}
				{t.label()}
			</a>
		{/each}
	</nav>

	{#if tab === "artifacts"}
		<div class="scrollbar-custom min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
			<ArtifactsList project="none" />
		</div>
	{:else}
		<div class="scrollbar-custom min-h-0 flex-1 scroll-pt-24 overflow-x-hidden overflow-y-auto">
			<div class="{s.STRIP} {rows.length > 0 ? s.STRIP_ACTIVE : s.STRIP_IDLE}">
				<div class="flex items-center gap-3">
					<div class={s.STRIP_TILE} class:grayscale={rows.length === 0}>
						<LucideMessageSquare class="size-5 text-accent" />
					</div>
					<div>
						<p class={s.STRIP_HEADLINE}>
							{#if searching}{m["chat.list.matching"]({
									query: query.trim(),
								})}{:else if archivedTab}{m["chat.list.archived"]()}{:else}{m[
									"chat.list.all"
								]()}{/if}
						</p>
						<p class={s.STRIP_DETAIL} role="status" aria-live="polite">
							{#if (loading && rows.length === 0) || sk.visible}
								<span class="inline-block h-[1.1em] w-28 align-middle">
									{#if sk.visible}<Skeleton width="7rem" height="0.75rem" />{/if}
								</span>
							{:else if searching}
								{m["chat.list.count_found"]({ count: rows.length, more: hasMore ? "+" : "" })}
							{:else if archivedTab}
								{m["chat.list.archived_count"]({ count: rows.length, more: hasMore ? "+" : "" })}
							{:else}
								{m["chat.list.count"]({ count: rows.length, more: hasMore ? "+" : "" })}
							{/if}
						</p>
					</div>
				</div>
				<div class="flex items-center gap-2">
					{#if rows.length > 0 && !selecting}
						<button
							type="button"
							class={s.SECONDARY}
							data-testid="chats-select"
							onclick={() => (selecting = true)}
						>
							<LucideListChecks class="size-4" />
							{m["select.start"]()}
						</button>
					{/if}
					<a href="{base}/" class={s.PRIMARY}>
						<LucidePlus class="size-4" />
						{m["chat.list.new_chat"]()}
					</a>
				</div>
			</div>

			<!-- Pinned to the top of the scrolling area, on the page's own
			     background so the rows pass behind it. Over a background pattern the bar has no
			     fill (appearance.css) and only the solid field covers them, so the hint is outside. -->
			<div
				class="chats-sticky sticky top-0 z-10 bg-page pt-1 pb-1.5"
				data-testid="chats-search-bar"
			>
				<div class="relative">
					<LucideSearch
						class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-faint"
					/>
					<input
						bind:this={searchEl}
						bind:value={input}
						oninput={onInput}
						onkeydown={(event) => {
							if (event.key === "Enter") {
								clearTimeout(debounce);
								clearTimeout(idle);
								run(true);
							}
							if (event.key === "Escape" && input) {
								event.preventDefault();
								void clear();
							}
						}}
						type="search"
						name="chat-search"
						data-testid="chats-search"
						aria-label={m["chat.list.search"]()}
						placeholder={m["chat.list.search"]()}
						maxlength={MAX_TITLE_QUERY_LENGTH}
						autocomplete="off"
						spellcheck="false"
						aria-describedby="chats-search-hint"
						class="{s.SEARCH} pr-9 pl-9 [&::-webkit-search-cancel-button]:hidden"
					/>
					{#if input}
						<button
							type="button"
							onclick={clear}
							aria-label={m["chat.list.clear_search"]()}
							class="absolute top-1/2 right-2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-ink-faint hover:bg-sunken hover:text-ink"
						>
							<LucideX class="size-4" />
						</button>
					{/if}
				</div>
			</div>
			<p id="chats-search-hint" class="mb-6 text-xs text-ink-faint">
				{m["chat.list.search_hint"]()}
			</p>

			{#if failure}
				<p class="{s.ERROR} mb-4">{failure}</p>
			{/if}

			{#if selecting}
				<SelectionBar
					count={selectedIds.length}
					total={rows.length}
					busy={bulkBusy}
					onall={selectAll}
					onnone={() => (selected = {})}
					oncancel={stopSelecting}
				>
					<button
						type="button"
						class={s.SECONDARY}
						disabled={bulkBusy || selectedIds.length === 0}
						data-testid="chats-bulk-archive"
						onclick={archiveSelected}
					>
						<LucideArchive class="size-4" />
						{archivedTab ? m["chat.archive.unarchive"]() : m["chat.archive.archive"]()}
					</button>
					<button
						type="button"
						class={s.SECONDARY}
						disabled={bulkBusy || selectedIds.length === 0}
						data-testid="chats-bulk-delete"
						onclick={() => (confirmingBulkDelete = true)}
					>
						<LucideTrash2 class="size-4" />
						{m["app.delete"]()}
					</button>
				</SelectionBar>
			{/if}

			{#if sk.visible}
				<SkeletonBusy region="chats" label={m["chat.list.loading"]()}>
					<SkeletonRows count={7} leading rowHeight="3.5rem" />
				</SkeletonBusy>
			{:else if rows.length > 0}
				<ul class="flex flex-col gap-2" data-testid="chats-list">
					{#each rows as row (String(row.id))}
						<li class="relative">
							<a
								href="{base}/conversation/{row.id}"
								data-testid="chats-row"
								class="{s.card(false)} block no-underline hover:border-line-strong {selected[
									String(row.id)
								]
									? 'border-accent!'
									: ''}"
								onclick={(event) => {
									if (!selecting) return;
									event.preventDefault();
									toggle(String(row.id));
								}}
							>
								<div class="py-3 pr-12 {selecting ? 'pl-11' : 'pl-4'}">
									<h2 class="{s.CARD_TITLE} font-medium">{row.title}</h2>
									<div
										class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-ink-muted"
									>
										<time
											datetime={new Date(row.lastActivityAt ?? row.updatedAt).toISOString()}
											title={formatDateTime(row.lastActivityAt ?? row.updatedAt, FULL_DATE_TIME)}
										>
											{formatRelativeTime(row.lastActivityAt ?? row.updatedAt)}
										</time>
										{#if row.model}
											<span class="min-w-0 truncate">{modelName(row.model)}</span>
										{/if}
										{#if row.projectId}
											<span class="{s.PILL} {s.PILL_TONES.busy} max-w-full min-w-0">
												<LucideFolderOpen class="size-3 shrink-0" />
												<span class="truncate"
													>{projectNames[row.projectId] ?? m["chat.list.project_fallback"]()}</span
												>
											</span>
										{/if}
									</div>
									{#if row.snippet}<ChatSnippet snippet={row.snippet} />{/if}
								</div>
							</a>
							{#if selecting}
								<input
									type="checkbox"
									class="absolute top-1/2 left-4 size-4 -translate-y-1/2"
									checked={!!selected[String(row.id)]}
									onchange={() => toggle(String(row.id))}
									aria-label={m["select.row"]({ title: row.title })}
									data-testid="chats-row-check"
								/>
							{/if}
							<div class="absolute top-2 right-2" class:hidden={selecting}>
								<MoveMenu
									label={row.title}
									onarchive={archivedTab ? undefined : () => void archiveChat(row)}
									onunarchive={archivedTab ? () => void unarchiveChat(row) : undefined}
									onmove={archivedTab ? undefined : () => (moving = row)}
									onremove={row.projectId && !archivedTab
										? () =>
												moveConversation(
													{
														id: String(row.id),
														title: row.title,
														model: row.model,
														updatedAt: row.updatedAt,
														lastActivityAt: row.lastActivityAt,
													},
													null,
													projectNames[row.projectId as string]
												).then((ok) => ok && moved(row, null))
										: undefined}
									ondelete={() => (deleting = $state.snapshot(row) as ChatRow)}
								/>
							</div>
						</li>
					{/each}
				</ul>
				{#if hasMore}
					<InfiniteScroll onvisible={more} />
				{/if}
			{:else if loading}
				<!-- inside the delay: nothing yet, neither a skeleton nor the empty state -->
			{:else if !failure}
				<div class={s.EMPTY} data-testid={searching ? "chats-no-results" : "chats-empty"}>
					<LucideMessageSquare class={s.EMPTY_ICON} />
					{#if searching}
						<p class={s.EMPTY_TITLE}>{m["chat.list.no_match"]({ query: query.trim() })}</p>
						<p class={s.EMPTY_DETAIL}>
							{m["chat.list.no_match_detail"]()}
						</p>
						<button type="button" onclick={clear} class={s.SECONDARY}
							>{m["chat.list.show_all"]()}</button
						>
					{:else if archivedTab}
						<p class={s.EMPTY_TITLE}>{m["chat.list.archived_empty"]()}</p>
						<p class={s.EMPTY_DETAIL}>{m["chat.list.archived_empty_detail"]()}</p>
					{:else}
						<p class={s.EMPTY_TITLE}>{m["chat.list.empty"]()}</p>
						<p class={s.EMPTY_DETAIL}>{m["chat.list.empty_detail"]()}</p>
						<a href="{base}/" class={s.PRIMARY}>
							<LucidePlus class="size-4" />
							{m["chat.list.start"]()}
						</a>
					{/if}
				</div>
			{/if}
		</div>
	{/if}
</div>
