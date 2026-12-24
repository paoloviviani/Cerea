<!--
	Tools → "Recent": the user's history for one tool, newest first, twenty at a time ("Show more"
	loads the next twenty). Each entry is a run's file and its results, kept until the user deletes it,
	like a chat's attachments: Open shows the result again (and makes the stored file the working
	file, so it can be run again with other options without uploading it); Delete removes the file,
	its results and anything cached from them, after a confirmation.

	The list is the page's own copy: `upsert` and `remove` keep it in step with what the runner does.
-->
<script lang="ts">
	import type { ToolRunItem } from "#lib/api/v3/tools.ts";
	import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
	import { runView } from "./runViews.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { formatDate, formatNumber } from "#lib/i18n/format.ts";
	import { formatFileSize } from "#lib/utils/fileBlock.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import type { ToolRunKind, ToolRunView } from "#lib/types/ToolRun.ts";

	interface Props {
		tool: ToolRunKind;
		/** `data-testid` prefix. */
		id: string;
		initial: { runs: ToolRunView[]; nextCursor: string | null };
		/** The entry the runner is working on, marked in the list. */
		activeId?: string | null;
		onopen: (run: ToolRunView) => void;
		/** An entry was deleted: the runner drops it if it was the open one. */
		ondeleted?: (id: string) => void;
	}

	let { tool, id, initial, activeId = null, onopen, ondeleted }: Props = $props();

	// svelte-ignore state_referenced_locally
	let runs = $state<ToolRunView[]>(initial.runs);
	// svelte-ignore state_referenced_locally
	let nextCursor = $state(initial.nextCursor);
	let confirming = $state<string | null>(null);
	let busy = $state<string | null>(null);
	let loadingMore = $state(false);
	let failure = $state<string | null>(null);

	/** An entry made or changed by a run goes (or stays) at the top. */
	export function upsert(run: ToolRunView) {
		runs = [run, ...runs.filter((r) => r.id !== run.id)].sort((a, b) =>
			a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0
		);
	}
	export function remove(runId: string) {
		runs = runs.filter((r) => r.id !== runId);
	}

	async function destroy(run: ToolRunView) {
		busy = run.id;
		failure = null;
		try {
			try {
				await apiV3(`/tools/runs/${encodeURIComponent(run.id)}`, { method: "DELETE" });
			} catch (err) {
				// A 404 means it is already gone: the list agrees either way.
				if (!(err instanceof ApiV3Error && err.status === 404)) throw err;
			}
			remove(run.id);
			confirming = null;
			ondeleted?.(run.id);
		} catch {
			failure = m["tools.recent.delete_failed"]();
		} finally {
			busy = null;
		}
	}

	async function more() {
		if (!nextCursor || loadingMore) return;
		loadingMore = true;
		failure = null;
		try {
			const query = new URLSearchParams({ tool, cursor: nextCursor });
			const page = await apiV3<{ items: ToolRunItem[]; nextCursor: string | null }>(
				`/tools/runs?${query}`
			);
			const known = new Set(runs.map((r) => r.id));
			runs = [...runs, ...page.items.map(runView).filter((r) => !known.has(r.id))];
			nextCursor = page.nextCursor;
		} catch {
			failure = m["tools.runner.network"]();
		} finally {
			loadingMore = false;
		}
	}

	function toolLabel(kind: ToolRunKind): string {
		return kind === "transcription"
			? m["tools.section.transcription"]()
			: m["tools.section.extraction"]();
	}
</script>

<section class="mt-8 flex min-w-0 flex-col gap-3" data-testid="{id}-recent">
	<div>
		<h2 class="text-sm font-medium text-ink">{m["tools.recent.title"]()}</h2>
		<p class="mt-1 text-xs text-ink-muted" data-testid="{id}-kept">
			{tool === "transcription"
				? m["tools.recent.kept_transcription"]()
				: m["tools.recent.kept_extraction"]()}
		</p>
	</div>

	{#if failure}
		<p class={s.ERROR} role="alert" data-testid="{id}-recent-error">{failure}</p>
	{/if}

	{#if runs.length === 0}
		<p class={s.NOTICE} data-testid="{id}-recent-empty">{m["tools.recent.empty"]()}</p>
	{:else}
		<ul class="flex min-w-0 flex-col gap-2" data-testid="{id}-recent-list">
			{#each runs as run (run.id)}
				<li
					class="min-w-0 rounded-xl border bg-surface px-3 py-2.5 {activeId === run.id
						? 'border-ink/40'
						: 'border-line'}"
					data-testid="{id}-recent-item"
				>
					<p class="truncate text-sm font-medium text-ink" title={run.name}>{run.name}</p>
					<p class="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-ink-muted">
						<span>{formatDate(run.createdAt)}</span>
						<span>{toolLabel(run.tool)}</span>
						<span>{formatFileSize(run.size)}</span>
						{#if run.producedBy}<span class="truncate">{run.producedBy}</span>{/if}
						{#if run.results.length > 1}
							<span>{m["tools.recent.results"]({ count: formatNumber(run.results.length) })}</span>
						{/if}
					</p>
					{#if confirming === run.id}
						<div class="mt-2 flex flex-col gap-2" data-testid="{id}-recent-confirm">
							<p class="text-xs text-ink">{m["tools.recent.confirm"]()}</p>
							<div class="flex flex-wrap gap-2">
								<button
									type="button"
									class={s.CARD_DESTRUCTIVE}
									disabled={busy === run.id}
									onclick={() => destroy(run)}
									data-testid="{id}-recent-confirm-delete"
								>
									{m["tools.recent.delete"]()}
								</button>
								<button
									type="button"
									class={s.CARD_ACTION}
									onclick={() => (confirming = null)}
									data-testid="{id}-recent-cancel"
								>
									{m["tools.recent.cancel"]()}
								</button>
							</div>
						</div>
					{:else}
						<div class="mt-2 flex flex-wrap gap-2">
							<button
								type="button"
								class={s.CARD_ACTION}
								onclick={() => onopen(run)}
								data-testid="{id}-recent-open"
							>
								{m["tools.recent.open"]()}
							</button>
							<button
								type="button"
								class={s.CARD_DESTRUCTIVE}
								onclick={() => (confirming = run.id)}
								data-testid="{id}-recent-delete"
							>
								{m["tools.recent.delete"]()}
							</button>
						</div>
					{/if}
				</li>
			{/each}
		</ul>
		{#if nextCursor}
			<button
				type="button"
				class="{s.SECONDARY} self-start"
				disabled={loadingMore}
				onclick={more}
				data-testid="{id}-recent-more"
			>
				{loadingMore ? m["tools.runner.working"]() : m["tools.recent.more"]()}
			</button>
		{/if}
	{/if}
</section>
