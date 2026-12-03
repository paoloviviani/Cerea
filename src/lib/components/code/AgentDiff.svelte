<!--
	What an agent changed, for review (backlog C221, the change review): the files of one
	turn (the turn holding `messageId`) or of the whole session, with +/− counts;
	one file opens as unified hunks with Keep and Revert per hunk and per file;
	selected lines can be put in the composer ("Ask about this").

	The data is `getAgentChanges` (the machine's `session.changes`: git snapshots
	around the turn, so shell writes count and the engine does not matter; a
	folder outside git falls back to the engine's own edit record, and the note
	at the top says which). Hunks and the revert arithmetic are `diffHunks`.

	Keep only marks a file or hunk as reviewed (kept in this browser). Revert
	writes the rebuilt file through `files.write` with the revision it read, and
	only when the file on disk is still exactly what the review shows: anything
	else is a conflict, and nothing is written. Nothing reverts without a click.
	A file the agent created is not revertable here (files.write cannot delete).

	Housed in the chat's shared side pane (the view mounts only while
	`sidePane.view` is "diff"). On a phone one file opens as a full-screen sheet.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { onMount, untrack } from "svelte";
	import IconDocument from "~icons/carbon/document";
	import IconRenew from "~icons/carbon/renew";
	import IconWarning from "~icons/carbon/warning-filled";
	import IconLocked from "~icons/carbon/locked";
	import IconChevronLeft from "~icons/carbon/chevron-left";
	import IconCheckmark from "~icons/carbon/checkmark";
	import {
		CodeApiError,
		FileConflictError,
		getAgentChanges,
		readWorkspaceFile,
		writeWorkspaceFile,
	} from "$lib/codeApi";
	import type { CodeChanges, CodeFileChange } from "$lib/types/CodeAgent";
	import { applyReverts, computeHunks, pairKey, quoteBlock, type Hunk } from "$lib/utils/diffHunks";
	import type { FileSaveBlock } from "$lib/utils/codeFiles";
	import * as s from "$lib/components/overlay/styles";

	interface Props {
		deviceId: string;
		agentId: string;
		/** The workspace the agent works in: where a revert is written. */
		workspaceId: string | null;
		/** Any message of the turn to review; none: the whole session. */
		messageId?: string | null;
		/** Bumped by the frame's Refresh button, which lives in the pane header. */
		refreshKey?: number;
		loading?: boolean;
		/** Why files cannot be written here (the deployment's switch, the
		 * machine's policy, an old galopin), or null: Revert is offered. */
		saveBlocked?: FileSaveBlock | null;
		/** "Ask about this": the quoted block for the composer. */
		onask?: (quote: string) => void;
	}

	let {
		deviceId,
		agentId,
		workspaceId,
		messageId = null,
		refreshKey = 0,
		loading = $bindable(true),
		saveBlocked = null,
		onask,
	}: Props = $props();

	const SAVE_BLOCKED: Record<FileSaveBlock, () => string> = {
		policy: m["code.files.save_blocked.policy"],
		machine: m["code.files.save_blocked.machine"],
		deployment: m["code.files.save_blocked.deployment"],
	};

	let changes = $state<CodeChanges | null>(null);
	let failure = $state<string | null>(null);
	let openPath = $state<string | null>(null);

	// ── Review marks (this browser only) ────────────────────────────────────
	interface Mark {
		/** Hash of the before/after the marks were made against. */
		pair: string;
		kept: boolean;
		keptHunks: number[];
		reverted: number[];
	}
	let marks = $state<Record<string, Mark>>({});
	/** What each file should hold on disk right now, as far as this review knows:
	 * the agent's text, or what a revert wrote. null: the file should not exist. */
	let disk = $state<Record<string, string | null>>({});
	let busy = $state<string | null>(null);
	let conflicts = $state<Record<string, boolean>>({});
	let errors = $state<Record<string, string>>({});

	let storeKey = $derived(`cerea:review:${deviceId}:${agentId}:${messageId ?? "session"}`);

	function readMarks(): Record<string, Mark> {
		try {
			const raw = localStorage.getItem(storeKey);
			return raw ? (JSON.parse(raw) as Record<string, Mark>) : {};
		} catch {
			return {};
		}
	}
	function writeMarks() {
		try {
			localStorage.setItem(storeKey, JSON.stringify($state.snapshot(marks)));
		} catch {
			/* storage unavailable: the marks live for this view only */
		}
	}

	let hunkCache = new Map<string, { key: string; hunks: Hunk[] }>();
	function hunks(file: CodeFileChange): Hunk[] {
		const key = pairKey(file.oldText, file.newText);
		const hit = hunkCache.get(file.path);
		if (hit && hit.key === key) return hit.hunks;
		const fresh =
			file.binary || file.large || file.redacted ? [] : computeHunks(file.oldText, file.newText);
		hunkCache.set(file.path, { key, hunks: fresh });
		return fresh;
	}

	function absorb(next: CodeChanges) {
		const stored = readMarks();
		const kept: Record<string, Mark> = {};
		const expected: Record<string, string | null> = {};
		hunkCache = new Map();
		for (const file of next.files) {
			const pair = pairKey(file.oldText, file.newText);
			const mark = stored[file.path];
			if (mark && mark.pair === pair) {
				kept[file.path] = mark;
				expected[file.path] =
					mark.reverted.length === 0 && file.status === "deleted"
						? null
						: applyReverts(file.oldText, file.newText, new Set(mark.reverted));
			} else {
				expected[file.path] = file.status === "deleted" ? null : file.newText;
			}
		}
		marks = kept;
		disk = expected;
		conflicts = {};
		errors = {};
	}

	async function load() {
		loading = true;
		failure = null;
		try {
			const next = await getAgentChanges(deviceId, agentId, messageId ?? undefined);
			absorb(next);
			changes = next;
			if (openPath && !next.files.some((f) => f.path === openPath)) openPath = null;
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.diff.could_not_load"]();
		} finally {
			loading = false;
		}
	}

	onMount(() => {
		void load();
	});
	let loadedKey = untrack(() => refreshKey);
	let loadedMessage = untrack(() => messageId);
	$effect(() => {
		const id = messageId;
		if (refreshKey === loadedKey && id === loadedMessage) return;
		loadedKey = refreshKey;
		loadedMessage = id;
		untrack(() => {
			openPath = null;
			void load();
		});
	});

	// ── Derived state per file ──────────────────────────────────────────────
	function revertedSet(path: string): Set<number> {
		return new Set(marks[path]?.reverted ?? []);
	}
	function stateOf(file: CodeFileChange): "kept" | "reverted" | "partly" | null {
		const total = hunks(file).length;
		const done = marks[file.path]?.reverted.length ?? 0;
		if (done > 0 && done >= total) return "reverted";
		if (done > 0) return "partly";
		return marks[file.path]?.kept ? "kept" : null;
	}
	const STATE_LABEL = {
		kept: m["code.review.state.kept"],
		reverted: m["code.review.state.reverted"],
		partly: m["code.review.state.partly"],
	};
	const STATUS_LABEL = {
		added: m["code.review.status.added"],
		modified: m["code.review.status.modified"],
		deleted: m["code.review.status.deleted"],
	};
	function counts(file: CodeFileChange): { added: number; removed: number } {
		const hs = hunks(file);
		return {
			added: hs.reduce((n, h) => n + h.added, 0),
			removed: hs.reduce((n, h) => n + h.removed, 0),
		};
	}
	/** A file the agent created cannot be removed by a write. */
	function canRevertFile(file: CodeFileChange): boolean {
		return file.status !== "added" && !file.binary && !file.large && !file.redacted;
	}
	let canWrite = $derived(saveBlocked === null && workspaceId !== null);

	let openFile = $derived(changes?.files.find((f) => f.path === openPath) ?? null);

	function ensureMark(file: CodeFileChange): Mark {
		const pair = pairKey(file.oldText, file.newText);
		const current = marks[file.path];
		if (current && current.pair === pair) return current;
		marks[file.path] = { pair, kept: false, keptHunks: [], reverted: [] };
		return marks[file.path];
	}

	// ── Keep ────────────────────────────────────────────────────────────────
	function keepFile(file: CodeFileChange) {
		ensureMark(file).kept = true;
		writeMarks();
	}
	function keepAll() {
		for (const file of changes?.files ?? []) {
			if (stateOf(file) !== "reverted") ensureMark(file).kept = true;
		}
		writeMarks();
	}
	function keepHunk(file: CodeFileChange, index: number) {
		const mark = ensureMark(file);
		if (!mark.keptHunks.includes(index)) mark.keptHunks = [...mark.keptHunks, index];
		writeMarks();
	}

	// ── Revert ──────────────────────────────────────────────────────────────
	/** Puts the chosen hunks back to their old text on the computer. The file is
	 * read first; unless it still holds exactly what this review shows, nothing
	 * is written (a conflict). */
	async function revert(file: CodeFileChange, which: number | "all") {
		if (!canWrite || workspaceId === null || busy) return;
		const all = hunks(file).map((h) => h.index);
		const next = which === "all" ? new Set(all) : new Set([...revertedSet(file.path), which]);
		const target = applyReverts(file.oldText, file.newText, next);
		const expected = disk[file.path] ?? null;
		busy = file.path;
		errors[file.path] = "";
		try {
			let revision: string | null = null;
			let present: string | null = null;
			try {
				const read = await readWorkspaceFile(deviceId, workspaceId, file.path);
				if (read.kind !== "text" || !read.eof || read.content === undefined) {
					conflicts[file.path] = true;
					return;
				}
				revision = read.revision;
				present = read.content;
			} catch (err) {
				if (!(err instanceof CodeApiError && err.status === 404)) throw err;
			}
			if (present !== expected) {
				conflicts[file.path] = true;
				return;
			}
			await writeWorkspaceFile(deviceId, workspaceId, file.path, target, revision);
			const mark = ensureMark(file);
			mark.reverted = [...next].sort((a, b) => a - b);
			mark.kept = false;
			disk[file.path] = target;
			conflicts[file.path] = false;
			writeMarks();
		} catch (err) {
			if (err instanceof FileConflictError) conflicts[file.path] = true;
			else
				errors[file.path] = m["code.review.revert_failed"]({
					path: file.path,
					error: err instanceof Error ? err.message : "",
				});
		} finally {
			busy = null;
		}
	}

	// ── Ask about this ──────────────────────────────────────────────────────
	let diffEl = $state<HTMLElement>();
	let selection = $state<{ from: number; to: number; text: string; note?: string } | null>(null);

	function readSelection() {
		const sel = typeof document === "undefined" ? null : document.getSelection();
		if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !diffEl) {
			selection = null;
			return;
		}
		const range = sel.getRangeAt(0);
		if (!diffEl.contains(range.commonAncestorContainer)) {
			selection = null;
			return;
		}
		const picked = [...diffEl.querySelectorAll<HTMLElement>("[data-ln]")].filter((el) =>
			range.intersectsNode(el)
		);
		if (picked.length === 0) {
			selection = null;
			return;
		}
		// Numbers come from the new file; only a selection of removed lines alone
		// falls back to the old file's.
		const numbered = picked.filter((el) => el.dataset.kind !== "del");
		const nums = (numbered.length ? numbered : picked).map((el) => Number(el.dataset.ln));
		const kinds = new Set(picked.map((el) => el.dataset.kind));
		selection = {
			from: Math.min(...nums),
			to: Math.max(...nums),
			text: picked.map((el) => el.querySelector(".dl-text")?.textContent ?? "").join("\n"),
			note:
				kinds.size === 1 && kinds.has("add")
					? m["code.review.ask_note_added"]()
					: kinds.size === 1 && kinds.has("del")
						? m["code.review.ask_note_removed"]()
						: undefined,
		};
	}
	$effect(() => {
		if (!openFile) return;
		document.addEventListener("selectionchange", readSelection);
		return () => {
			document.removeEventListener("selectionchange", readSelection);
			selection = null;
		};
	});
	function ask() {
		if (!selection || !openFile) return;
		onask?.(
			quoteBlock(openFile.path, selection.from, selection.to, selection.text, selection.note)
		);
		document.getSelection()?.removeAllRanges();
		selection = null;
	}

	// ── Notes ───────────────────────────────────────────────────────────────
	let note = $derived.by(() => {
		if (!changes) return null;
		if (changes.legacy) return m["code.review.note_legacy"]();
		if (changes.source === "events") return m["code.review.note_events"]();
		if (changes.source === "uncommitted")
			return messageId
				? m["code.review.note_uncommitted"]()
				: m["code.review.note_uncommitted_session"]();
		if (changes.running) return m["code.review.note_running"]();
		return null;
	});
	let heading = $derived(
		changes?.scope === "turn" ? m["code.review.title_turn"]() : m["code.review.title_session"]()
	);
	function sinceText(ms: number): string {
		return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	}
	function lineLabel(h: Hunk): string {
		if (h.added === 0) return m["code.review.after_line"]({ line: h.newStart });
		return h.newStart === h.newEnd
			? m["code.review.line"]({ line: h.newStart })
			: m["code.review.lines"]({ from: h.newStart, to: h.newEnd });
	}
	const BTN =
		"rounded-md border border-line px-2 py-1 text-xs text-ink hover:bg-sunken disabled:opacity-50";
</script>

<div class="relative flex h-full min-h-0 flex-col">
	<div class="scrollbar-custom flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
		{#if loading && !changes}
			<div class={s.EMPTY}>
				<IconRenew class="{s.EMPTY_ICON} animate-spin" />
				<p class={s.EMPTY_TITLE}>{m["code.diff.loading"]()}</p>
			</div>
		{:else if failure}
			<div class={s.ERROR}>
				<p class="flex items-center gap-1.5 font-medium">
					<IconWarning class="size-4" />
					{m["code.diff.failed"]()}
				</p>
				<p class="mt-1">{failure}</p>
			</div>
		{:else if changes}
			<div class="flex flex-col gap-1" data-testid="review-head">
				<div class="flex items-center gap-2">
					<h3 class="min-w-0 flex-1 truncate text-sm font-medium text-ink">{heading}</h3>
					{#if changes.files.length > 1}
						<button type="button" class={BTN} onclick={keepAll} data-testid="review-keep-all">
							{m["code.review.keep_all"]()}
						</button>
					{/if}
				</div>
				{#if changes.since && changes.source === "git"}
					<p class="text-xs text-ink-muted">
						{m["code.review.since"]({ time: sinceText(changes.since) })}
					</p>
				{/if}
				{#if note}
					<p class={s.NOTICE} data-testid="review-note" data-source={changes.source}>{note}</p>
				{/if}
				{#if saveBlocked}
					<p class="flex items-start gap-1.5 text-xs text-ink-muted" data-testid="review-write-off">
						<IconLocked class="mt-0.5 size-3.5 shrink-0" />
						{SAVE_BLOCKED[saveBlocked]()}
					</p>
				{:else}
					<p class="text-xs text-ink-faint">{m["code.review.confirm_hint"]()}</p>
				{/if}
			</div>

			{#if changes.files.length === 0}
				<div class={s.EMPTY}>
					<IconDocument class={s.EMPTY_ICON} />
					<p class={s.EMPTY_TITLE}>{m["code.diff.empty_title"]()}</p>
					<p class={s.EMPTY_DETAIL}>{m["code.diff.empty_detail"]()}</p>
				</div>
			{:else}
				<ul
					class="flex flex-col gap-2"
					aria-label={m["code.review.list_label"]()}
					data-testid="review-files"
				>
					{#each changes.files as file (file.path)}
						{@const stats = counts(file)}
						{@const state = stateOf(file)}
						<li>
							<button
								type="button"
								class="{s.card(
									false
								)} flex w-full items-center gap-2 px-4 py-2.5 text-left font-mono text-xs"
								data-testid="review-file"
								data-path={file.path}
								onclick={() => (openPath = file.path)}
							>
								<IconDocument class="size-4 shrink-0 text-ink-muted" />
								<span class="min-w-0 flex-1 truncate text-ink">{file.path}</span>
								{#if file.status}
									<span class="shrink-0 text-ink-muted">{STATUS_LABEL[file.status]()}</span>
								{/if}
								<span class="shrink-0 text-green-700 dark:text-green-400">+{stats.added}</span>
								<span class="shrink-0 text-red-700 dark:text-red-400">−{stats.removed}</span>
								{#if state}
									<span
										class="shrink-0 rounded-full bg-sunken px-2 py-0.5 text-[10px] text-ink-muted"
										data-testid="review-file-state">{STATE_LABEL[state]()}</span
									>
								{/if}
							</button>
						</li>
					{/each}
				</ul>
				{#if changes.truncated}
					<p class="text-xs text-ink-muted">{m["code.review.truncated"]()}</p>
				{/if}
			{/if}
		{/if}
	</div>

	{#if openFile}
		{@const file = openFile}
		{@const list = hunks(file)}
		{@const state = stateOf(file)}
		{@const stats = counts(file)}
		<!-- One file: the pane's own view on a wide screen, a full-screen sheet on a
		     phone (the side pane there is a drawer, too narrow for a diff). -->
		<div
			class="absolute inset-0 z-10 flex min-h-0 flex-col bg-white max-sm:fixed max-sm:z-[60] dark:bg-gray-900"
			data-testid="review-file-view"
			data-path={file.path}
		>
			<div class="flex flex-none items-center gap-2 border-b border-line px-3 py-2">
				<button
					type="button"
					class="flex items-center gap-0.5 rounded-md px-1.5 py-1 text-xs text-ink-muted hover:bg-sunken hover:text-ink"
					onclick={() => (openPath = null)}
					data-testid="review-back"
				>
					<IconChevronLeft class="size-4" />
					{m["code.review.back"]()}
				</button>
				<span class="min-w-0 flex-1 truncate font-mono text-xs text-ink" title={file.path}
					>{file.path}</span
				>
				<span class="shrink-0 font-mono text-xs text-green-700 dark:text-green-400"
					>+{stats.added}</span
				>
				<span class="shrink-0 font-mono text-xs text-red-700 dark:text-red-400"
					>−{stats.removed}</span
				>
			</div>
			<div class="flex flex-none flex-wrap items-center gap-2 border-b border-line px-3 py-2">
				{#if state}
					<span
						class="rounded-full bg-sunken px-2 py-0.5 text-[10px] text-ink-muted"
						data-testid="review-open-state"
					>
						{STATE_LABEL[state]()}
					</span>
				{/if}
				<span class="flex-1"></span>
				<button
					type="button"
					class={BTN}
					title={m["code.review.keep_title"]()}
					onclick={() => keepFile(file)}
					data-testid="review-keep-file"
				>
					<IconCheckmark class="mr-0.5 inline size-3.5" />{m["code.review.keep"]()}
				</button>
				{#if canWrite && canRevertFile(file)}
					<button
						type="button"
						class={BTN}
						disabled={busy !== null || state === "reverted"}
						onclick={() => revert(file, "all")}
						data-testid="review-revert-file"
					>
						{busy === file.path ? m["code.review.reverting"]() : m["code.review.revert_file"]()}
					</button>
				{/if}
			</div>
			{#if conflicts[file.path]}
				<p class="{s.ERROR} m-3 text-xs" role="alert" data-testid="review-conflict">
					{m["code.review.conflict"]({ path: file.path })}
				</p>
			{/if}
			{#if errors[file.path]}
				<p class="{s.ERROR} m-3 text-xs" role="alert" data-testid="review-error">
					{errors[file.path]}
				</p>
			{/if}
			<div class="scrollbar-custom min-h-0 flex-1 overflow-auto px-3 py-3" bind:this={diffEl}>
				{#if file.redacted}
					<p class={s.NOTICE}>{m["code.review.protected"]()}</p>
				{:else if file.binary || file.large}
					<p class={s.NOTICE}>{m["code.review.not_text"]()}</p>
				{:else if list.length === 0}
					<p class={s.NOTICE}>{m["code.review.no_changes"]()}</p>
				{:else}
					{#if file.status === "added"}
						<p class="mb-2 text-xs text-ink-muted">{m["code.review.cannot_remove"]()}</p>
					{/if}
					{#each list as hunk (hunk.index)}
						{@const done = revertedSet(file.path).has(hunk.index)}
						<section
							class="mb-4 overflow-hidden rounded-lg border border-line {done ? 'opacity-60' : ''}"
							data-testid="review-hunk"
							data-index={hunk.index}
							data-reverted={done ? "true" : undefined}
						>
							<header
								class="flex flex-wrap items-center gap-2 border-b border-line bg-sunken px-3 py-1.5 text-xs"
							>
								<span class="min-w-0 flex-1 font-mono text-ink-muted">{lineLabel(hunk)}</span>
								{#if done}
									<span class="text-ink-muted" data-testid="review-hunk-reverted">
										{m["code.review.state.reverted"]()}
									</span>
								{:else}
									{#if marks[file.path]?.keptHunks.includes(hunk.index)}
										<span class="text-ink-muted">{m["code.review.state.kept"]()}</span>
									{:else}
										<button
											type="button"
											class={BTN}
											title={m["code.review.keep_title"]()}
											onclick={() => keepHunk(file, hunk.index)}
											data-testid="review-keep-hunk">{m["code.review.keep"]()}</button
										>
									{/if}
									{#if canWrite && canRevertFile(file) && list.length > 1}
										<button
											type="button"
											class={BTN}
											disabled={busy !== null}
											onclick={() => revert(file, hunk.index)}
											data-testid="review-revert-hunk">{m["code.review.revert_change"]()}</button
										>
									{/if}
								{/if}
							</header>
							<div class="diff-view overflow-x-auto font-mono text-xs leading-relaxed">
								{#each hunk.lines as line, i (i)}
									{@const n = line.newLine ?? line.oldLine ?? 0}
									<div class="dl dl-{line.type}" data-ln={n} data-kind={line.type}>
										<span class="dl-gutter" aria-hidden="true">{line.type === "del" ? "" : n}</span>
										<span class="dl-sign" aria-hidden="true"
											>{line.type === "add" ? "+" : line.type === "del" ? "−" : " "}</span
										>
										<span class="dl-text">{line.text}</span>
									</div>
								{/each}
							</div>
						</section>
					{/each}
				{/if}
			</div>
			<div class="flex flex-none items-center gap-2 border-t border-line px-3 py-2 text-xs">
				{#if selection}
					<span class="min-w-0 flex-1 truncate font-mono text-ink-muted">
						{selection.from === selection.to
							? m["code.review.line"]({ line: selection.from })
							: m["code.review.lines"]({ from: selection.from, to: selection.to })}
					</span>
					<button
						type="button"
						class="{BTN} font-medium"
						title={m["code.review.ask_title"]()}
						onclick={ask}
						data-testid="review-ask"
					>
						{m["code.review.ask"]()}
					</button>
				{:else}
					<span class="text-ink-faint">{m["code.review.select_hint"]()}</span>
				{/if}
			</div>
		</div>
	{/if}
</div>

<style>
	/* Unified diff lines: a gutter with the line number (not selectable text),
	   the sign, then the text. Background-only tints keep the text legible; the
	   colours are the artifact panel's diff palette. */
	.dl {
		display: flex;
		min-width: max-content;
		white-space: pre;
	}
	@media (max-width: 639px) {
		.dl {
			min-width: 0;
			white-space: pre-wrap;
			word-break: break-all;
		}
	}
	.dl-gutter {
		flex: none;
		width: 3.25rem;
		padding-right: 0.5rem;
		text-align: right;
		user-select: none;
		color: var(--colour-ink-faint, #9ca3af);
	}
	.dl-sign {
		flex: none;
		width: 1.25rem;
		user-select: none;
		text-align: center;
	}
	.dl-text {
		flex: 1;
	}
	.dl-add {
		background: rgba(80, 161, 79, 0.1);
	}
	.dl-del {
		background: rgba(228, 86, 73, 0.09);
	}
	.dl-add .dl-sign {
		color: #50a14f;
	}
	.dl-del .dl-sign {
		color: #e45649;
	}
	:global(.dark) .dl-add {
		background: rgba(152, 195, 121, 0.12);
	}
	:global(.dark) .dl-del {
		background: rgba(224, 108, 117, 0.12);
	}
	:global(.dark) .dl-add .dl-sign {
		color: #98c379;
	}
	:global(.dark) .dl-del .dl-sign {
		color: #e06c75;
	}
</style>
