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
	`sidePane.view` is "diff"). On a phone the pane is the whole screen and Back returns from one file to the list.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { onMount, untrack } from "svelte";
	import { sidePane } from "$lib/stores/sidePane.svelte";
	import CodeMergeView from "./CodeMergeView.svelte";
	import IconDocument from "~icons/carbon/document";
	import IconRenew from "~icons/carbon/renew";
	import IconWarning from "~icons/carbon/warning-filled";
	import IconLocked from "~icons/carbon/locked";
	import IconChevronLeft from "~icons/carbon/chevron-left";
	import IconCheckmark from "~icons/carbon/checkmark";
	import {
		CodeApiError,
		FileConflictError,
		deleteWorkspaceFile,
		getAgentChanges,
		getReviewMarks,
		readWorkspaceFile,
		saveReviewMark,
		writeWorkspaceFile,
		type CodeReviewMark,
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
		/** This galopin has `files.delete`: Revert of a file the agent created deletes it. */
		deleteSupported?: boolean;
		/** "Ask about this": the quoted block for the composer. */
		onask?: (quote: string) => void;
		/** A "Hunks / Side by side" switch (side by side is CodeMergeView) is offered
		 * when the pane is wide enough (`SIDE_BY_SIDE_MIN`); narrower, and on a
		 * phone, it is the hunk listing only. False keeps the listing everywhere. */
		sideBySide?: boolean;
	}

	let {
		deviceId,
		agentId,
		workspaceId,
		messageId = null,
		refreshKey = 0,
		loading = $bindable(true),
		saveBlocked = null,
		deleteSupported = false,
		onask,
		sideBySide = true,
	}: Props = $props();

	const SIDE_BY_SIDE_MIN = 720;
	let paneWidth = $state(0);

	// Hunks (Keep / Revert per hunk, Ask about this) is the default; Side by side
	// is a viewing choice, kept for this browser session and this agent, never
	// stored by Cerea.
	type DiffView = "hunks" | "side";
	const viewKey = () => `code-review-view:${agentId}`;
	function readView(): DiffView {
		try {
			return sessionStorage.getItem(viewKey()) === "side" ? "side" : "hunks";
		} catch {
			return "hunks";
		}
	}
	let diffView = $state<DiffView>(readView());
	function chooseView(v: DiffView) {
		diffView = v;
		selection = null;
		try {
			sessionStorage.setItem(viewKey(), v);
		} catch {
			/* private mode: the choice lasts until the pane closes */
		}
	}
	const wide = $derived(sideBySide && paneWidth >= SIDE_BY_SIDE_MIN);

	const SAVE_BLOCKED: Record<FileSaveBlock, () => string> = {
		policy: m["code.files.save_blocked.policy"],
		machine: m["code.files.save_blocked.machine"],
		deployment: m["code.files.save_blocked.deployment"],
	};

	let changes = $state<CodeChanges | null>(null);
	let failure = $state<string | null>(null);
	let openPath = $state<string | null>(null);

	// ── Review marks (stored per user by Cerea) ─────────────────────────────
	/** A file's marks: hunks are named by their stable key. */
	type Mark = CodeReviewMark;
	let marks = $state<Record<string, Mark>>({});
	/** What each file should hold on disk right now, as far as this review knows:
	 * the agent's text, or what a revert wrote. null: the file should not exist. */
	let disk = $state<Record<string, string | null>>({});
	let busy = $state<string | null>(null);
	let conflicts = $state<Record<string, boolean>>({});
	let errors = $state<Record<string, string>>({});
	let marksFailed = $state(false);
	/** The path whose delete is waiting for a click on Delete (the viewer has no confirm()). */
	let confirmDelete = $state<string | null>(null);

	let turnKey = $derived(messageId ?? "session");

	/** Optimistic: the mark is already in `marks`; this tells Cerea, and says so when it cannot. */
	function persist(path: string) {
		const mark = marks[path];
		if (!mark) return;
		saveReviewMark(deviceId, agentId, turnKey, path, $state.snapshot(mark) as Mark).then(
			() => (marksFailed = false),
			() => (marksFailed = true)
		);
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

	function absorb(next: CodeChanges, stored: Record<string, Mark>) {
		const kept: Record<string, Mark> = {};
		const expected: Record<string, string | null> = {};
		hunkCache = new Map();
		for (const file of next.files) {
			const pair = pairKey(file.oldText, file.newText);
			const mark = stored[file.path];
			const live = new Set(hunks(file).map((h) => h.key));
			// A mark made against another before/after keeps only the hunks that are still there.
			const same = mark?.pair === pair;
			const reverted = (mark?.reverted ?? []).filter((k) => live.has(k));
			if (mark) {
				kept[file.path] = {
					pair,
					kept: same && mark.kept,
					deleted: same && mark.deleted,
					keptHunks: mark.keptHunks.filter((k) => live.has(k)),
					reverted,
				};
			}
			const idx = new Set(
				hunks(file)
					.filter((h) => reverted.includes(h.key))
					.map((h) => h.index)
			);
			if (same && mark?.deleted) expected[file.path] = null;
			else if (file.status === "deleted" && reverted.length === 0) expected[file.path] = null;
			else expected[file.path] = applyReverts(file.oldText, file.newText, idx);
		}
		marks = kept;
		disk = expected;
		conflicts = {};
		errors = {};
		confirmDelete = null;
	}

	async function load() {
		loading = true;
		failure = null;
		try {
			const [next, stored] = await Promise.all([
				getAgentChanges(deviceId, agentId, messageId ?? undefined),
				getReviewMarks(deviceId, agentId, turnKey).then(
					(r) => r.marks,
					() => ({}) as Record<string, Mark>
				),
			]);
			absorb(next, stored);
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

	// One file open is one step into the pane: Back (the phone's too) returns to the list.
	$effect(() => {
		if (!openFile) return;
		const back = () => (openPath = null);
		sidePane.setViewBack(back);
		return () => sidePane.clearViewBack(back);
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
	/** Indices of the hunks reverted (all of them once a created file is deleted). */
	function revertedSet(file: CodeFileChange): Set<number> {
		const mark = marks[file.path];
		if (!mark) return new Set();
		const hs = hunks(file);
		if (mark.deleted) return new Set(hs.map((h) => h.index));
		return new Set(hs.filter((h) => mark.reverted.includes(h.key)).map((h) => h.index));
	}
	function stateOf(file: CodeFileChange): "kept" | "reverted" | "partly" | null {
		const total = hunks(file).length;
		const done = revertedSet(file).size;
		if (marks[file.path]?.deleted || (done > 0 && done >= total)) return "reverted";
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
	/** A file the agent created is reverted by deleting it: needs `files.delete`. */
	function canRevertFile(file: CodeFileChange): boolean {
		if (file.binary || file.large || file.redacted) return false;
		return file.status !== "added" || deleteSupported;
	}
	let canWrite = $derived(saveBlocked === null && workspaceId !== null);

	let openFile = $derived(changes?.files.find((f) => f.path === openPath) ?? null);

	function ensureMark(file: CodeFileChange): Mark {
		const pair = pairKey(file.oldText, file.newText);
		const current = marks[file.path];
		if (current && current.pair === pair) return current;
		marks[file.path] = { pair, kept: false, deleted: false, keptHunks: [], reverted: [] };
		return marks[file.path];
	}

	// ── Keep ────────────────────────────────────────────────────────────────
	function keepFile(file: CodeFileChange) {
		ensureMark(file).kept = true;
		persist(file.path);
	}
	function keepAll() {
		for (const file of changes?.files ?? []) {
			if (stateOf(file) === "reverted") continue;
			ensureMark(file).kept = true;
			persist(file.path);
		}
	}
	function keepHunk(file: CodeFileChange, key: string) {
		const mark = ensureMark(file);
		if (!mark.keptHunks.includes(key)) mark.keptHunks = [...mark.keptHunks, key];
		persist(file.path);
	}

	// ── Revert ──────────────────────────────────────────────────────────────
	/** Reads the file and says whether it still holds exactly what this review shows; the
	 * revision to write against comes with it. null: a conflict (already recorded). */
	async function readCurrent(
		file: CodeFileChange
	): Promise<{ revision: string | null; present: string | null } | null> {
		if (workspaceId === null) return null;
		try {
			const read = await readWorkspaceFile(deviceId, workspaceId, file.path);
			if (read.kind !== "text" || !read.eof || read.content === undefined) {
				conflicts[file.path] = true;
				return null;
			}
			return { revision: read.revision, present: read.content };
		} catch (err) {
			if (err instanceof CodeApiError && err.status === 404)
				return { revision: null, present: null };
			throw err;
		}
	}

	/** Puts the chosen hunks back to their old text on the computer. The file is
	 * read first; unless it still holds exactly what this review shows, nothing
	 * is written (a conflict). */
	async function revert(file: CodeFileChange, which: number | "all") {
		if (!canWrite || workspaceId === null || busy) return;
		if (file.status === "added") {
			confirmDelete = file.path;
			return;
		}
		const current = revertedSet(file);
		const all = hunks(file).map((h) => h.index);
		const next = which === "all" ? new Set(all) : new Set([...current, which]);
		const target = applyReverts(file.oldText, file.newText, next);
		const expected = disk[file.path] ?? null;
		busy = file.path;
		errors[file.path] = "";
		try {
			const now = await readCurrent(file);
			if (!now) return;
			if (now.present !== expected) {
				conflicts[file.path] = true;
				return;
			}
			await writeWorkspaceFile(deviceId, workspaceId, file.path, target, now.revision);
			const mark = ensureMark(file);
			const keys = hunks(file)
				.filter((h) => next.has(h.index))
				.map((h) => h.key);
			mark.reverted = keys;
			mark.kept = false;
			disk[file.path] = target;
			conflicts[file.path] = false;
			persist(file.path);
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

	/** Revert of a file the agent created: delete it, once confirmed, against the revision read. */
	async function deleteCreated(file: CodeFileChange) {
		confirmDelete = null;
		if (!canWrite || !deleteSupported || workspaceId === null || busy) return;
		busy = file.path;
		errors[file.path] = "";
		try {
			const now = await readCurrent(file);
			if (!now) return;
			if (now.present !== (disk[file.path] ?? null) || now.revision === null) {
				conflicts[file.path] = true;
				return;
			}
			await deleteWorkspaceFile(deviceId, workspaceId, file.path, now.revision);
			const mark = ensureMark(file);
			mark.deleted = true;
			mark.kept = false;
			disk[file.path] = null;
			conflicts[file.path] = false;
			persist(file.path);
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

<div class="relative flex h-full min-h-0 flex-col" bind:clientWidth={paneWidth}>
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
								)} flex w-full flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2.5 text-left font-mono text-xs"
								data-testid="review-file"
								data-path={file.path}
								onclick={() => (openPath = file.path)}
							>
								<!-- Narrow: the path has a line of its own (long ones wrap, the directory
								     dimmed, the file name never cut); the status, counts and badge follow. -->
								<span class="flex min-w-0 items-center gap-2 max-sm:basis-full sm:flex-1">
									<IconDocument class="size-4 shrink-0 text-ink-muted" />
									<span
										class="min-w-0 text-ink max-sm:break-all sm:truncate"
										data-testid="review-file-name"
										>{#if file.path.includes("/")}<span class="text-ink-muted"
												>{file.path.slice(0, file.path.lastIndexOf("/") + 1)}</span
											>{file.path.slice(
												file.path.lastIndexOf("/") + 1
											)}{:else}{file.path}{/if}</span
									>
								</span>
								{#if file.status}
									<span class="shrink-0 text-ink-muted max-sm:pl-6"
										>{STATUS_LABEL[file.status]()}</span
									>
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
		<!-- One file, over the list inside the pane. On a phone the pane is the whole
		     screen and its own Back (the header arrow, the phone's) returns to the
		     list, so the sheet's Back button is only for wider screens. -->
		<div
			class="absolute inset-0 z-10 flex min-h-0 flex-col bg-white dark:bg-gray-900"
			data-testid="review-file-view"
			data-path={file.path}
		>
			<div class="flex flex-none items-center gap-2 border-b border-line px-3 py-2">
				<button
					type="button"
					class="flex items-center gap-0.5 rounded-md px-1.5 py-1 text-xs text-ink-muted hover:bg-sunken hover:text-ink max-md:hidden"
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
				{#if wide && !file.redacted && !file.binary && !file.large && list.length > 0}
					<div
						class="flex overflow-hidden rounded-md border border-line text-xs"
						role="group"
						aria-label={m["code.review.view"]()}
						data-testid="review-view-switch"
					>
						{#each [["hunks", m["code.review.view_hunks"]()], ["side", m["code.review.view_side"]()]] as [v, label] (v)}
							<button
								type="button"
								class="px-2 py-1 {diffView === v
									? 'bg-sunken font-medium text-ink'
									: 'text-ink-muted hover:bg-sunken hover:text-ink'}"
								aria-pressed={diffView === v}
								onclick={() => chooseView(v as DiffView)}
								data-testid="review-view-{v}">{label}</button
							>
						{/each}
					</div>
				{/if}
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
			{#if canWrite && file.status === "added" && !deleteSupported && !file.binary && !file.large && !file.redacted}
				<p class="px-3 py-2 text-xs text-ink-muted" data-testid="review-delete-old">
					{m["code.review.delete_old_galopin"]()}
				</p>
			{/if}
			{#if confirmDelete === file.path}
				<div
					class="flex flex-wrap items-center gap-2 border-b border-line bg-sunken px-3 py-2 text-xs"
					role="alertdialog"
					aria-label={m["code.review.delete_confirm_label"]()}
					data-testid="review-delete-confirm"
				>
					<span class="min-w-0 flex-1 text-ink">
						{(changes?.scope === "turn"
							? m["code.review.delete_confirm_turn"]
							: m["code.review.delete_confirm_session"])({ path: file.path })}
					</span>
					<button type="button" class={BTN} onclick={() => (confirmDelete = null)}>
						{m["code.review.cancel"]()}
					</button>
					<button
						type="button"
						class="{BTN} font-medium"
						onclick={() => deleteCreated(file)}
						data-testid="review-delete-go"
					>
						{m["code.review.delete"]()}
					</button>
				</div>
			{/if}
			{#if marksFailed}
				<p class="px-3 py-2 text-xs text-ink-muted" data-testid="review-marks-failed">
					{m["code.review.marks_failed"]()}
				</p>
			{/if}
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
				{:else if wide && diffView === "side"}
					<div data-testid="diff-side-by-side">
						<CodeMergeView
							original={file.oldText}
							modified={file.newText}
							path={file.path}
							layout="side"
							originalLabel={m["code.diff.before"]()}
							modifiedLabel={m["code.diff.after"]()}
						/>
					</div>
				{:else}
					{#each list as hunk (hunk.index)}
						{@const done = revertedSet(file).has(hunk.index)}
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
									{#if marks[file.path]?.keptHunks.includes(hunk.key)}
										<span class="text-ink-muted">{m["code.review.state.kept"]()}</span>
									{:else}
										<button
											type="button"
											class={BTN}
											title={m["code.review.keep_title"]()}
											onclick={() => keepHunk(file, hunk.key)}
											data-testid="review-keep-hunk">{m["code.review.keep"]()}</button
										>
									{/if}
									{#if canWrite && canRevertFile(file) && file.status !== "added" && list.length > 1}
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
