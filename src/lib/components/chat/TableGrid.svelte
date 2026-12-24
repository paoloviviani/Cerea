<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { formatNumber } from "#lib/i18n/format.ts";
	import {
		compareTableCells,
		MAX_TABLE_RENDER_ROWS,
		parseCsvTable,
		rowMatchesQuery,
		serializeCsv,
	} from "#lib/utils/csv.ts";
	import { escapeHTML } from "#lib/utils/markedLight.ts";
	import { apiV3, apiV3Response } from "#lib/utils/apiV3.ts";
	import type { z } from "zod";
	import type { meEndpoint } from "#lib/api/v3/me.ts";
	import { AgentEditRefused, agentEditMessage } from "#lib/utils/agentEdit.ts";
	import { onDestroy, onMount, tick, untrack } from "svelte";

	import LucideArrowUp from "~icons/lucide/arrow-up";
	import LucideArrowDown from "~icons/lucide/arrow-down";
	import LucidePencil from "~icons/lucide/pencil";
	import LucidePlus from "~icons/lucide/plus";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import LucideFileOutput from "~icons/lucide/file-output";
	import LucideLoaderCircle from "~icons/lucide/loader-circle";

	/**
	 * The `table` artifact's preview: CSV with a header row gridded into a
	 * sortable, filterable table. Header copy/download in the panel chrome
	 * carry the full CSV; this view only slices what is shown.
	 *
	 * Streaming never reaches this component: like every other previewable
	 * kind, an incomplete version renders the raw text in the code tab until
	 * the closing tag lands.
	 */
	interface Props {
		content: string;
		/** The artifact's title: the name of the Excel file */
		title?: string;
		/**
		 * Hand editing (ADR 0136): given, the toolbar offers Edit. Called with the whole table as CSV
		 * when a session saves; `session` is the same for every save of one editing session, so the
		 * caller keeps one version per session. A rejection keeps the editor open with its changes.
		 */
		onsave?: (csv: string, session: string) => Promise<void>;
		/** Edit is shown but off, e.g. while the assistant's reply is being written */
		editDisabled?: boolean;
		/**
		 * The assistant holds the table (its turn read or changed it): an open editor saves and goes
		 * read-only until the turn ends.
		 */
		locked?: boolean;
		/** Told when an editing session starts and ends (the caller keeps the editor's heartbeat for the turn lock). */
		onediting?: (editing: boolean) => void;
		/**
		 * Whether unsaved cells are saved when the table goes away (another document, the pane
		 * closed), as the chat's table does. A file on the user's computer is never written behind
		 * their back: its table sets this false and the changes are discarded.
		 */
		saveOnLeave?: boolean;
	}

	let {
		content,
		title = "",
		onsave,
		editDisabled = false,
		locked = false,
		onediting,
		saveOnLeave = true,
	}: Props = $props();

	let table = $derived(parseCsvTable(content));
	let query = $state("");
	/** Sorted column, or null for source order; a third click clears back to it. */
	let sortCol = $state<number | null>(null);
	let sortDir = $state<1 | -1>(1);

	// ---- hand editing: a draft of the whole table, kept apart from the artifact until saved
	type DraftRow = { id: number; cells: string[] };
	let editing = $state(false);
	let draftHeader = $state<string[]>([]);
	let draftRows = $state<DraftRow[]>([]);
	let nextRowId = 0;
	let session = "";
	let saving = $state(false);
	let saveFailed = $state(false);
	/** Why the last save was refused, when the caller says (a write to the user's computer). */
	let saveFailedText = $state<string | null>(null);
	// A grid that is built while the table is locked (the pane re-renders it when the assistant's new
	// version starts to stream in) did not see the lock begin, but the lock only exists for an editing
	// session (`ArtifactEditLink`), so its note belongs there too: it lasts as long as the lock.
	let lockedNote = $state(untrack(() => locked));
	let confirmDiscard = $state(false);
	let baseline = "";

	let draftCsv = $derived(
		editing
			? serializeCsv(
					draftHeader,
					draftRows.map((r) => r.cells)
				)
			: ""
	);
	let dirty = $derived(editing && draftCsv !== baseline);

	function startEdit() {
		if (!table || !onsave || editDisabled || locked || editing) return;
		draftHeader = [...table.header];
		draftRows = table.rows.map((cells) => ({ id: nextRowId++, cells: [...cells] }));
		baseline = serializeCsv(
			draftHeader,
			draftRows.map((r) => r.cells)
		);
		session = crypto.randomUUID();
		query = "";
		sortCol = null;
		saveFailed = false;
		lockedNote = false;
		confirmDiscard = false;
		editing = true;
	}

	function addRow() {
		draftRows = [...draftRows, { id: nextRowId++, cells: draftHeader.map(() => "") }];
		const id = draftRows.at(-1)?.id;
		void tick().then(() =>
			document.querySelector<HTMLElement>(`[data-row-id="${id}"] textarea`)?.focus()
		);
	}

	function deleteRow(id: number) {
		draftRows = draftRows.filter((r) => r.id !== id);
	}

	/** Save the draft (when it changed) and leave editing. Returns false when the save failed and the editor stays. */
	async function finishEdit(): Promise<boolean> {
		if (!editing) return true;
		if (!dirty || !onsave) {
			editing = false;
			return true;
		}
		saving = true;
		saveFailed = false;
		saveFailedText = null;
		try {
			await onsave(draftCsv, session);
			editing = false;
			return true;
		} catch (err) {
			saveFailed = true;
			if (err instanceof AgentEditRefused) {
				saveFailedText = agentEditMessage(err.reason);
			}
			return false;
		} finally {
			saving = false;
		}
	}

	function cancelEdit() {
		if (dirty && !confirmDiscard) {
			confirmDiscard = true;
			return;
		}
		editing = false;
		confirmDiscard = false;
	}

	function cellKeydown(ev: KeyboardEvent, rowId: number) {
		// Enter goes down a row like a spreadsheet; Shift+Enter is a line break inside the cell
		if (ev.key !== "Enter" || ev.shiftKey || ev.isComposing) return;
		ev.preventDefault();
		const target = ev.currentTarget as HTMLElement;
		const col = target.dataset.col;
		const at = draftRows.findIndex((r) => r.id === rowId);
		const next = draftRows[at + 1];
		if (!next) return;
		document
			.querySelector<HTMLElement>(`[data-row-id="${next.id}"] textarea[data-col="${col}"]`)
			?.focus();
	}

	$effect(() => {
		const now = editing;
		untrack(() => onediting?.(now));
	});

	// The assistant took the table: what the user typed is saved as their version, the editor closes
	$effect(() => {
		if (!locked) return;
		untrack(() => {
			if (!editing) return;
			void finishEdit().then(() => (lockedNote = true));
		});
	});
	$effect(() => {
		if (!locked) lockedNote = false;
	});

	/** Cells typed and not saved: the panel asks before it switches away from them. */
	export function hasUnsaved(): boolean {
		return dirty;
	}

	// Unsaved cells of a file on the user's computer are never written behind their back, so the
	// page asks before it unloads with them (the markdown editor does the same).
	$effect(() => {
		if (saveOnLeave || !dirty) return;
		const guard = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener("beforeunload", guard);
		return () => window.removeEventListener("beforeunload", guard);
	});

	// Leaving with unsaved cells (another document, the pane closed) saves them as the session's version
	onDestroy(() => {
		if (saveOnLeave && editing && dirty && onsave) void onsave(draftCsv, session).catch(() => {});
	});

	// ---- Export to Excel
	let xlsxAvailable = $state(false);
	let xlsxBusy = $state(false);
	let xlsxFailed = $state(false);
	onMount(() => {
		apiV3<z.infer<typeof meEndpoint.response>>("/me")
			.then(({ features }) => (xlsxAvailable = features.tableXlsx === true))
			.catch(() => (xlsxAvailable = false));
	});

	async function exportExcel() {
		if (xlsxBusy || !table) return;
		xlsxBusy = true;
		xlsxFailed = false;
		try {
			// What is on screen goes, including cells typed but not yet saved
			const csv = editing ? draftCsv : content;
			const res = await apiV3Response("/tables/xlsx", {
				method: "POST",
				// The workbook's title is at most 200 characters.
				body: { content: csv, title: title.slice(0, 200) },
			});
			if (!res.ok) throw new Error(String(res.status));
			const blob = await res.blob();
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = `${
				title
					.replace(/[^\p{L}\p{N} _-]+/gu, "")
					.trim()
					.replace(/\s+/g, "-") || "table"
			}.xlsx`;
			document.body.appendChild(a);
			a.click();
			a.remove();
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
		} catch {
			xlsxFailed = true;
		} finally {
			xlsxBusy = false;
		}
	}

	function toggleSort(col: number) {
		if (sortCol !== col) {
			sortCol = col;
			sortDir = 1;
		} else if (sortDir === 1) {
			sortDir = -1;
		} else {
			sortCol = null;
			sortDir = 1;
		}
	}

	let filtered = $derived.by(() => {
		const rows = table?.rows ?? [];
		const matching = rows.filter((row) => rowMatchesQuery(row, query));
		if (sortCol === null || !table) return matching;
		const col = sortCol;
		const dir = sortDir;
		return [...matching].sort((a, b) => dir * compareTableCells(a[col] ?? "", b[col] ?? ""));
	});

	// More to the right (or left) than fits: a fade on that edge says so, since
	// a thin scrollbar alone does not.
	let scroller: HTMLDivElement | undefined = $state();
	let moreRight = $state(false);
	let moreLeft = $state(false);
	function measure() {
		if (!scroller) return;
		moreLeft = scroller.scrollLeft > 1;
		moreRight = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1;
	}
	$effect(() => {
		// Re-measure when the content, filter or width changes.
		void shown;
		if (!scroller) return;
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(scroller);
		const inner = scroller.firstElementChild;
		if (inner) observer.observe(inner);
		return () => observer.disconnect();
	});

	let totalRows = $derived(table?.rows.length ?? 0);
	let capped = $derived(filtered.length > MAX_TABLE_RENDER_ROWS);
	let shown = $derived(capped ? filtered.slice(0, MAX_TABLE_RENDER_ROWS) : filtered);

	let countLabel = $derived.by(() => {
		if (!table) return "";
		const q = query.trim();
		if (capped)
			return m["chat.table.count_capped"]({
				max: formatNumber(MAX_TABLE_RENDER_ROWS),
				shown: formatNumber(filtered.length),
				total: formatNumber(totalRows),
			});
		if (q) {
			return m["chat.table.count_filtered"]({
				shown: formatNumber(filtered.length),
				total: formatNumber(totalRows),
			});
		}
		return m["chat.table.count"]({ count: totalRows, formatted: formatNumber(totalRows) });
	});
</script>

{#if !table}
	<div class="px-6 py-5">
		<p class="mb-2 text-xs text-warn">
			{m["chat.table.plain_text"]()}
		</p>
		<!-- eslint-disable svelte/no-at-html-tags -->
		<pre
			class="scrollbar-custom max-h-full overflow-auto rounded-lg border border-line bg-sunken p-3 font-mono text-xs break-words whitespace-pre-wrap text-ink">{@html escapeHTML(
				content
			)}</pre>
	</div>
{:else}
	<div class="flex h-full flex-col" data-testid="table-grid">
		<div class="flex flex-none flex-wrap items-center gap-2 px-6 pt-4 pb-2">
			{#if !editing}
				<label class="min-w-40 flex-1">
					<span class="sr-only">{m["chat.table.filter"]()}</span>
					<input
						type="search"
						bind:value={query}
						placeholder={m["chat.table.filter_placeholder"]()}
						aria-label={m["chat.table.filter"]()}
						class="w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
					/>
				</label>
				<span class="flex-none text-xs text-ink-faint tabular-nums">
					{countLabel}
				</span>
			{:else}
				<span class="min-w-40 flex-1 text-xs text-ink-faint">
					{m["chat.table.editing_hint"]()}
				</span>
			{/if}
			{#if lockedNote}
				<span class="flex-none text-xs text-warn" role="status" data-testid="table-locked-note">
					{m["chat.table.locked_note"]()}
				</span>
			{/if}
			{#if saveFailed}
				<span class="flex-none text-xs text-danger" role="alert" data-testid="table-save-failed">
					{saveFailedText ?? m["chat.table.save_failed"]()}
				</span>
			{/if}
			{#if xlsxFailed}
				<span class="flex-none text-xs text-danger" role="alert" data-testid="table-export-failed">
					{m["chat.table.export_failed"]()}
				</span>
			{/if}
			<div class="flex flex-none items-center gap-1">
				{#if editing}
					<button
						type="button"
						class="btn rounded-md px-2 py-1 text-xs font-medium hover:bg-hover disabled:opacity-40"
						data-testid="table-edit-cancel"
						disabled={saving}
						onclick={cancelEdit}
					>
						{confirmDiscard ? m["chat.table.discard_confirm"]() : m["chat.table.edit_cancel"]()}
					</button>
					<button
						type="button"
						class="btn rounded-md bg-accent-solid px-2 py-1 text-xs font-medium text-white hover:bg-accent-solid-hover disabled:opacity-40"
						data-testid="table-edit-done"
						disabled={saving}
						onclick={() => void finishEdit()}
					>
						{m["chat.table.edit_done"]()}
					</button>
				{:else if onsave}
					<button
						type="button"
						class="btn gap-1 rounded-md px-2 py-1 text-xs font-medium hover:bg-hover disabled:opacity-40"
						data-testid="table-edit"
						title={m["chat.table.edit"]()}
						disabled={editDisabled || locked}
						onclick={startEdit}
					>
						<LucidePencil />
						<span class="max-md:hidden">{m["chat.table.edit"]()}</span>
					</button>
				{/if}
				{#if xlsxAvailable}
					<button
						type="button"
						class="btn gap-1 rounded-md px-2 py-1 text-xs font-medium hover:bg-hover disabled:opacity-40"
						data-testid="table-export-excel"
						title={m["chat.table.export_excel_title"]()}
						disabled={xlsxBusy || saving}
						onclick={exportExcel}
					>
						{#if xlsxBusy}<LucideLoaderCircle class="animate-spin" />{:else}<LucideFileOutput
							/>{/if}
						<span class="max-md:hidden">{m["chat.table.export_excel"]()}</span>
					</button>
				{/if}
			</div>
		</div>
		<div class="relative min-h-0 min-w-0 flex-1">
			{#if moreLeft}
				<div
					aria-hidden="true"
					data-testid="table-fade-left"
					class="pointer-events-none absolute inset-y-0 left-0 z-20 w-6 bg-linear-to-r from-black/10 to-transparent dark:from-black/40"
				></div>
			{/if}
			{#if moreRight}
				<div
					aria-hidden="true"
					data-testid="table-fade-right"
					class="pointer-events-none absolute inset-y-0 right-0 z-20 w-8 bg-linear-to-l from-black/15 to-transparent dark:from-black/50"
				></div>
			{/if}
			<div
				bind:this={scroller}
				onscroll={measure}
				data-testid="table-scroller"
				class="table-scroll max-h-full max-w-full overflow-auto px-6 pb-3"
			>
				<table class="w-full border-collapse text-xs">
					<thead class="sticky top-0 z-10">
						<tr>
							{#if editing}
								<th class="w-8 border border-line bg-sunken">
									<span class="sr-only">{m["chat.table.delete_row"]()}</span>
								</th>
								{#each draftHeader as _head, col (col)}
									<th
										scope="col"
										class="border border-line bg-sunken p-0 text-left font-semibold text-ink-muted"
									>
										<textarea
											rows="1"
											class="table-cell-input font-semibold"
											aria-label={m["chat.table.column"]({ number: col + 1 })}
											bind:value={draftHeader[col]}
										></textarea>
									</th>
								{/each}
							{:else}
								{#each table.header as head, col (col)}
									<th
										scope="col"
										aria-sort={sortCol === col
											? sortDir === 1
												? "ascending"
												: "descending"
											: "none"}
										class="border border-line bg-sunken p-0 text-left font-semibold text-ink-muted {col ===
										0
											? 'sticky left-0 z-10'
											: ''}"
									>
										<button
											type="button"
											class="btn flex w-full cursor-pointer items-center gap-1 px-2 py-1.5 text-left hover:bg-hover"
											title={sortCol === col
												? sortDir === 1
													? m["chat.table.sorted_asc"]()
													: m["chat.table.sorted_desc"]()
												: m["chat.table.sort_by"]({
														column: head || m["chat.table.column_lower"]({ number: col + 1 }),
													})}
											onclick={() => toggleSort(col)}
										>
											<span class="min-w-0 flex-1 break-words"
												>{head || m["chat.table.column"]({ number: col + 1 })}</span
											>
											{#if sortCol === col}
												{#if sortDir === 1}
													<LucideArrowUp class="flex-none text-xs" />
												{:else}
													<LucideArrowDown class="flex-none text-xs" />
												{/if}
											{/if}
										</button>
									</th>
								{/each}
							{/if}
						</tr>
					</thead>
					<tbody>
						{#if editing}
							{#each draftRows as row (row.id)}
								<tr
									data-row-id={row.id}
									class="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-900 dark:even:bg-gray-800/40"
								>
									<td class="w-8 border border-line p-0 text-center align-top">
										<button
											type="button"
											class="btn size-7 text-ink-faint hover:text-danger"
											title={m["chat.table.delete_row"]()}
											aria-label={m["chat.table.delete_row"]()}
											data-testid="table-delete-row"
											onclick={() => deleteRow(row.id)}
										>
											<LucideTrash2 />
										</button>
									</td>
									{#each row.cells as _cell, col (col)}
										<td class="max-w-64 min-w-24 border border-line p-0 align-top">
											<textarea
												rows="1"
												data-col={col}
												class="table-cell-input"
												aria-label={m["chat.table.cell_label"]({
													column: draftHeader[col] || m["chat.table.column"]({ number: col + 1 }),
												})}
												bind:value={row.cells[col]}
												onkeydown={(ev) => cellKeydown(ev, row.id)}
											></textarea>
										</td>
									{/each}
								</tr>
							{:else}
								<tr>
									<td
										colspan={draftHeader.length + 1}
										class="border border-line px-2 py-6 text-center text-ink-faint"
									>
										{m["chat.table.no_rows"]()}
									</td>
								</tr>
							{/each}
						{:else}
							{#each shown as row, r (`${r}:${row.join("|")}`)}
								<tr
									class="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-900 dark:even:bg-gray-800/40"
								>
									{#each row as cell, col (col)}
										<td
											class="max-w-64 min-w-24 border border-line px-2 py-1 align-top break-words text-ink {col ===
											0
												? 'sticky left-0 bg-sunken font-medium'
												: ''}"
											title={cell}
										>
											{cell}
										</td>
									{/each}
								</tr>
							{:else}
								<tr>
									<td
										colspan={table.header.length}
										class="border border-line px-2 py-6 text-center text-ink-faint"
									>
										{query.trim() ? m["chat.table.no_match"]() : m["chat.table.no_rows"]()}
									</td>
								</tr>
							{/each}
						{/if}
					</tbody>
				</table>
				{#if editing}
					<button
						type="button"
						class="mt-2 btn gap-1 rounded-md px-2 py-1 text-xs font-medium hover:bg-hover"
						data-testid="table-add-row"
						onclick={addRow}
					>
						<LucidePlus />
						{m["chat.table.add_row"]()}
					</button>
				{/if}
			</div>
		</div>
	</div>
{/if}

<style>
	/* A cell you type in: fills its grid cell, grows with its text, looks like the cell it replaces */
	.table-cell-input {
		display: block;
		width: 100%;
		min-height: 2rem;
		resize: none;
		overflow: hidden;
		field-sizing: content;
		background: transparent;
		color: inherit;
		padding: 0.25rem 0.5rem;
		font: inherit;
		border: 0;
		outline: none;
	}
	.table-cell-input:focus {
		box-shadow: inset 0 0 0 2px rgb(96 165 250);
	}
	/* A scrollbar you can see: the table's own, right under its last row, because
	   the thin transparent one used elsewhere left the cut-off column unexplained. */
	.table-scroll::-webkit-scrollbar {
		height: 12px;
		width: 12px;
	}
	.table-scroll::-webkit-scrollbar-track {
		background: rgba(0, 0, 0, 0.06);
		border-radius: 9999px;
	}
	.table-scroll::-webkit-scrollbar-thumb {
		background: rgba(100, 100, 100, 0.55);
		border-radius: 9999px;
		border: 2px solid transparent;
		background-clip: padding-box;
	}
	:global(.dark) .table-scroll::-webkit-scrollbar-track {
		background: rgba(255, 255, 255, 0.08);
	}
	:global(.dark) .table-scroll::-webkit-scrollbar-thumb {
		background: rgba(200, 200, 200, 0.5);
		background-clip: padding-box;
	}
</style>
