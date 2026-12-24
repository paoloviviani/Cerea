<!--
	The Artifacts tab: everything the model made in your own chats, one row per
	artifact, newest first. It is the project page's tab (`project` is the
	project's id) and the chats page's tab (`project="none"`: the chats that
	are in no project).

	A row shows what the side panel shows for the artifact: its name, what kind
	it is, the latest version and how many there are, the chat it came from and
	when. The name and the chat open that chat with the artifact in the side
	panel (`?artifact=`), which is the preview; the download takes the latest
	version. Nothing here deletes an artifact (it belongs to its chat and goes
	with it); the row's ⋯ menu can delete its older versions (C122).

	The name filter narrows as you type (after a short pause); more rows load
	as the end of the list scrolls into view. Loads in `onMount`: this renders
	as part of a page, and a page body runs on the server, where a relative
	fetch has no origin.
-->
<script lang="ts">
	import type { z } from "zod";
	import type { listArtifactsEndpoint } from "#lib/api/v3/artifacts.ts";
	import { apiV3 } from "#lib/utils/apiV3.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { onMount } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { MAX_TITLE_QUERY_LENGTH } from "#lib/constants/pagination.ts";
	import { formatRelativeTime } from "#lib/utils/relativeTime.ts";
	import { formatDateTime } from "#lib/i18n/format.ts";
	import { FULL_DATE_TIME } from "#lib/i18n/dateOptions.ts";
	import { fileKindLabel, formatFileSize } from "#lib/utils/filePreview.ts";
	import TypeTile from "./TypeTile.svelte";
	import { artifactIcon, artifactTag, fileIcon, fileTag } from "#lib/utils/artifactIcons.ts";
	import InfiniteScroll from "#lib/components/InfiniteScroll.svelte";
	import * as s from "#lib/components/overlay/styles.ts";
	import RowMenu from "#lib/components/nav/RowMenu.svelte";
	import DeleteOlderVersionsModal from "#lib/components/chat/DeleteOlderVersionsModal.svelte";
	import { deleteOlderVersions } from "#lib/utils/artifactVersions.ts";
	import { agentVersionUrl, pruneAgentArtifact } from "#lib/utils/agentArtifactsApi.ts";
	import LucideTrash2 from "~icons/lucide/trash-2";

	import LucideDownload from "~icons/lucide/download";
	import LucideX from "~icons/lucide/x";
	import LucideSearch from "~icons/lucide/search";
	import LucideShapes from "~icons/lucide/shapes";
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonRows from "#lib/components/skeleton/SkeletonRows.svelte";
	import Skeleton from "#lib/components/skeleton/Skeleton.svelte";

	type Page = z.output<typeof listArtifactsEndpoint.response>;
	type Row = Page["items"][number];

	/** A project's id, or "none" for the chats that are in no project. */
	let { project }: { project: string } = $props();

	let input = $state("");
	let query = $state("");
	let rows = $state<Row[]>([]);
	let hasMore = $state(false);
	let loading = $state(true);
	/** The first load only: a page of more rows or a refresh keeps the rows on screen. */
	const sk = delayedLoading(() => loading && rows.length === 0);
	let failure = $state<string | null>(null);
	let nextCursor: string | null = null;
	/** Bumped on every new filter, so a slow answer to an old one is dropped. */
	let generation = 0;
	let debounce: ReturnType<typeof setTimeout> | undefined;

	/** "Delete older versions": the row being confirmed, and the note on the last one done. */
	let pruning = $state<Row | null>(null);
	let pruneBusy = $state(false);
	let pruneNote = $state<{ key: string; text: string } | null>(null);
	const rowKey = (row: Row) =>
		row.agent
			? `agent:${row.agent.artifactId}`
			: `${row.conversationId}:${row.kind}:${row.identifier}`;

	async function confirmPrune() {
		const row = pruning;
		if (!row) return;
		pruneBusy = true;
		try {
			if (row.agent) {
				const { deleted, keptShared, keptVersionIds } = await pruneAgentArtifact(
					row.agent.artifactId
				);
				row.versionCount = keptVersionIds.length;
				pruneNote = {
					key: rowKey(row),
					text:
						keptShared > 0
							? m["chat.panel.delete_older_done"]({ deleted, kept: keptShared })
							: m["chat.panel.delete_older_done_plain"]({ deleted }),
				};
				return;
			}
			const result = await deleteOlderVersions({
				// Only an agent's file has no chat.
				conversationId: row.conversationId ?? "",
				identifier: row.identifier,
			});
			row.versionCount = 1 + result.keptShared;
			pruneNote = {
				key: rowKey(row),
				text:
					result.keptShared > 0
						? m["chat.panel.delete_older_done"]({
								deleted: result.deleted,
								kept: result.keptShared,
							})
						: m["chat.panel.delete_older_done_plain"]({ deleted: result.deleted }),
			};
		} catch {
			pruneNote = { key: rowKey(row), text: m["chat.panel.delete_older_failed"]() };
		} finally {
			pruneBusy = false;
			pruning = null;
		}
	}

	const searching = $derived(query.trim() !== "");

	async function load(reset: boolean) {
		if (reset) {
			generation++;
			nextCursor = null;
			loading = true;
		}
		const mine = generation;
		try {
			const params = new URLSearchParams({ projectId: project });
			// The box takes no more than this; a longer paste is cut, as the server takes no more.
			if (query.trim()) params.set("q", query.trim().slice(0, MAX_TITLE_QUERY_LENGTH));
			if (nextCursor) params.set("cursor", nextCursor);
			const result = await apiV3<Page>(`/artifacts?${params}`);
			if (mine !== generation) return;
			// A row that moved to the top since the last page can be listed again: once is enough.
			const have = new Set(reset ? [] : rows.map(rowKey));
			rows = [...(reset ? [] : rows), ...result.items.filter((row) => !have.has(rowKey(row)))];
			nextCursor = result.nextCursor;
			hasMore = nextCursor !== null;
			failure = null;
		} catch {
			if (mine !== generation) return;
			failure = m["artifacts.list.load_failed"]();
			hasMore = false;
		} finally {
			if (mine === generation) loading = false;
		}
	}

	function more() {
		if (hasMore && !loading) {
			loading = true;
			void load(false);
		}
	}

	function filter(value: string) {
		if (value.trim() === query.trim()) return;
		query = value;
		void load(true);
	}

	function onInput() {
		clearTimeout(debounce);
		debounce = setTimeout(() => filter(input), 250);
	}

	function clear() {
		clearTimeout(debounce);
		input = "";
		filter("");
	}

	onMount(() => {
		void load(true);
		return () => clearTimeout(debounce);
	});

	/** The chat, with the artifact open in its side panel. */
	const openHref = (row: Row) =>
		row.agent
			? `${base}/code?${new URLSearchParams({ device: row.agent.computerId, ws: row.agent.workspaceId, agent: row.agent.sessionId })}`
			: `${base}/conversation/${row.conversationId}?artifact=${encodeURIComponent(row.identifier)}`;

	/** A file is downloaded from the store; a text artifact is cut from its chat. */
	const downloadHref = (row: Row) =>
		row.agent && row.versionId
			? agentVersionUrl(row.agent.artifactId, row.versionId)
			: row.kind === "file"
				? `${base}/conversation/${row.conversationId}/code-execution/output/${String(row.web?.sha256)}`
				: `${base}/api/v3/conversations/${row.conversationId}/artifacts/content?identifier=${encodeURIComponent(row.identifier)}`;

	const ARTIFACT_KINDS = [
		"code",
		"html",
		"markdown",
		"mermaid",
		"react",
		"slides",
		"svg",
		"table",
	] as const;
	type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
	const artifactKind = (type: string): ArtifactKind =>
		(ARTIFACT_KINDS as readonly string[]).includes(type) ? (type as ArtifactKind) : "code";

	function kindLabel(row: Row): string {
		return row.kind === "file" || row.kind === "agent"
			? fileKindLabel(row.name, row.type)
			: m[`chat.artifact.kind.${artifactKind(row.type)}`]();
	}

	const iconFor = (row: Row) =>
		row.kind === "artifact" ? artifactIcon(row.type) : fileIcon(row.name, row.type);

	/** The line under a row: the chat it came from, or the computer and session an agent showed it in. */
	function sourceLabel(row: Row): string {
		if (!row.agent) return m["artifacts.list.from_chat"]({ title: row.conversationTitle ?? "" });
		return row.agent.sessionTitle
			? m["artifacts.list.from_agent_session"]({
					computer: row.agent.computerName,
					session: row.agent.sessionTitle,
				})
			: m["artifacts.list.from_agent"]({ computer: row.agent.computerName });
	}
</script>

<div class="flex flex-col gap-4 pb-6" data-testid="artifacts-list">
	<div class="{s.STRIP} {rows.length > 0 ? s.STRIP_ACTIVE : s.STRIP_IDLE}">
		<div class="flex items-center gap-3">
			<div class={s.STRIP_TILE} class:grayscale={rows.length === 0}>
				<LucideShapes class="size-5 text-accent" />
			</div>
			<div>
				<p class={s.STRIP_HEADLINE}>
					{#if searching}{m["chat.list.matching"]({ query: query.trim() })}{:else}{m[
							"artifacts.list.headline"
						]()}{/if}
				</p>
				<p class={s.STRIP_DETAIL} role="status" aria-live="polite">
					{#if (loading && rows.length === 0) || sk.visible}
						<span class="inline-block h-[1.1em] w-28 align-middle">
							{#if sk.visible}<Skeleton width="7rem" height="0.75rem" />{/if}
						</span>
					{:else if searching}
						{m["artifacts.list.count_found"]({ count: rows.length, more: hasMore ? "+" : "" })}
					{:else}
						{m["artifacts.list.count"]({ count: rows.length, more: hasMore ? "+" : "" })}
					{/if}
				</p>
			</div>
		</div>
		<p class="hidden max-w-xs text-xs text-ink-muted sm:block">
			{project === "none" ? m["artifacts.list.scope_chats"]() : m["artifacts.list.scope_project"]()}
		</p>
	</div>

	<div class="relative">
		<LucideSearch
			class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-faint"
		/>
		<input
			bind:value={input}
			oninput={onInput}
			onkeydown={(event) => {
				if (event.key === "Enter") {
					clearTimeout(debounce);
					filter(input);
				}
				if (event.key === "Escape" && input) {
					event.preventDefault();
					clear();
				}
			}}
			type="search"
			name="artifact-search"
			data-testid="artifacts-search"
			aria-label={m["artifacts.list.search"]()}
			placeholder={m["artifacts.list.search"]()}
			maxlength={MAX_TITLE_QUERY_LENGTH}
			autocomplete="off"
			spellcheck="false"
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

	{#if failure}
		<p class={s.ERROR} role="alert">{failure}</p>
	{/if}

	{#if sk.visible}
		<SkeletonBusy label={m["artifacts.list.loading"]()}>
			<SkeletonRows count={7} leading rowHeight="3.5rem" />
		</SkeletonBusy>
	{:else if rows.length > 0}
		<ul class="flex flex-col gap-2" data-testid="artifacts-rows">
			{#each rows as row (rowKey(row))}
				<li
					class="{s.card(false)} flex items-start gap-3 py-3 pr-3 pl-3"
					data-testid="artifacts-row"
				>
					<TypeTile
						icon={iconFor(row)}
						tag={row.kind === "artifact" ? artifactTag(row.type) : fileTag(row.name)}
					/>
					<div class="min-w-0 flex-1">
						<a
							href={openHref(row)}
							aria-label={row.agent
								? m["artifacts.list.open_agent"]({ name: row.name })
								: m["artifacts.list.open"]({ name: row.name })}
							class="{s.CARD_TITLE} block font-medium no-underline hover:underline"
						>
							{row.name}
						</a>
						<div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
							<span class="{s.PILL} {s.PILL_TONES.busy}">{kindLabel(row)}</span>
							<span>
								{m["chat.panel.version"]({ number: row.version })} ·
								{m["artifacts.list.versions"]({ count: row.versionCount })}
							</span>
							{#if row.size !== undefined}<span>{formatFileSize(row.size)}</span>{/if}
							<time datetime={row.updatedAt} title={formatDateTime(row.updatedAt, FULL_DATE_TIME)}>
								{formatRelativeTime(row.updatedAt)}
							</time>
						</div>
						{#if pruneNote?.key === rowKey(row)}
							<p
								class="mt-1 text-xs text-ink-muted"
								role="status"
								data-testid="artifacts-prune-note"
							>
								{pruneNote.text}
							</p>
						{/if}
						<a
							href={openHref(row)}
							class="mt-1 block max-w-full truncate text-xs text-accent no-underline hover:underline"
						>
							{sourceLabel(row)}
						</a>
					</div>
					<a
						href={downloadHref(row)}
						download
						data-sveltekit-reload
						aria-label={m["artifacts.list.download"]({ name: row.name })}
						title={m["artifacts.list.download"]({ name: row.name })}
						class="flex size-8 shrink-0 items-center justify-center rounded-md text-ink-muted hover:bg-sunken hover:text-ink"
					>
						<LucideDownload class="size-4" />
					</a>
					{#if row.versionCount > 1}
						<RowMenu label={row.name}>
							{#snippet children(close)}
								<button
									type="button"
									role="menuitem"
									data-testid="artifacts-delete-older"
									onclick={() => {
										close();
										pruning = row;
									}}
									class="flex h-8 w-full items-center gap-2 px-3 text-left text-sm whitespace-nowrap text-ink-muted hover:bg-hover"
								>
									<LucideTrash2 class="size-3.5" />
									{m["chat.panel.delete_older"]()}
								</button>
							{/snippet}
						</RowMenu>
					{/if}
				</li>
			{/each}
		</ul>
		{#if hasMore}
			<InfiniteScroll onvisible={more} />
		{/if}
	{:else if loading}
		<!-- inside the delay: nothing yet, neither a skeleton nor the empty state -->
	{:else if !failure}
		<div class={s.EMPTY} data-testid={searching ? "artifacts-no-results" : "artifacts-empty"}>
			<LucideShapes class={s.EMPTY_ICON} />
			{#if searching}
				<p class={s.EMPTY_TITLE}>{m["artifacts.list.no_match"]({ query: query.trim() })}</p>
				<p class={s.EMPTY_DETAIL}>{m["artifacts.list.no_match_detail"]()}</p>
				<button type="button" onclick={clear} class={s.SECONDARY}>
					{m["artifacts.list.show_all"]()}
				</button>
			{:else}
				<p class={s.EMPTY_TITLE}>{m["artifacts.list.empty"]()}</p>
				<p class={s.EMPTY_DETAIL}>
					{project === "none"
						? m["artifacts.list.empty_chats"]()
						: m["artifacts.list.empty_project"]()}
				</p>
			{/if}
		</div>
	{/if}
</div>

{#if pruning}
	<DeleteOlderVersionsModal
		count={pruning.versionCount - 1}
		busy={pruneBusy}
		onclose={() => (pruning = null)}
		onconfirm={confirmPrune}
	/>
{/if}
