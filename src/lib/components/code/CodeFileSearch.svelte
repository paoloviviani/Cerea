<!--
	Quick open and search in files for the /code explorer (ADR 0135): a sheet
	over the files pane, so it works the same at phone width. "Go to file"
	finds a file by a few letters of its path (files.find); "Search in files"
	finds lines of text (files.grep) and groups them by file. Picking a result
	opens the file, at the line for a text hit.

	A galopin that predates `fileSearch` cannot answer either: the sheet then
	says to update it instead of showing controls that would fail.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { onDestroy, onMount } from "svelte";
	import IconClose from "~icons/carbon/close";
	import IconDocument from "~icons/carbon/document";
	import { findWorkspaceFiles, grepWorkspaceFiles } from "$lib/codeApi";
	import { groupMatches, snippet, splitPath } from "$lib/utils/codeFileSearch";
	import type { FilesGrepResult } from "$lib/types/machineProtocol";
	import { formatNumber } from "$lib/i18n/format";

	export type SearchMode = "files" | "text";

	interface Props {
		deviceId: string;
		workspaceId: string;
		mode: SearchMode;
		/** False for a galopin without `fileSearch`: only the update note shows. */
		supported: boolean;
		onopen: (path: string, line?: number) => void;
		onclose: () => void;
	}

	let { deviceId, workspaceId, mode = $bindable(), supported, onopen, onclose }: Props = $props();

	const DEBOUNCE_MS = 180;

	let query = $state("");
	let glob = $state("");
	let caseSensitive = $state(false);
	let regex = $state(false);
	let paths = $state<string[]>([]);
	let grep = $state<FilesGrepResult | null>(null);
	/** The length of the plain text the shown hits were found for (0 for a pattern): what is marked. */
	let shownLength = $state(0);
	let truncated = $state(false);
	let searched = $state(false);
	let busy = $state(false);
	let failure = $state<string | null>(null);
	let active = $state(0);
	let input = $state<HTMLInputElement>();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let controller: AbortController | null = null;

	const groups = $derived(grep ? groupMatches(grep.matches) : []);

	onMount(() => input?.focus());
	onDestroy(() => {
		if (timer) clearTimeout(timer);
		controller?.abort();
	});

	async function run() {
		controller?.abort();
		const term = query.trim();
		if (!term) {
			paths = [];
			grep = null;
			truncated = false;
			searched = false;
			busy = false;
			failure = null;
			return;
		}
		const askedLength = regex ? 0 : query.length;
		const mine = new AbortController();
		controller = mine;
		busy = true;
		try {
			if (mode === "files") {
				const res = await findWorkspaceFiles(deviceId, workspaceId, term, mine.signal);
				if (mine.signal.aborted) return;
				paths = res.paths;
				truncated = res.truncated;
				active = 0;
			} else {
				const res = await grepWorkspaceFiles(
					deviceId,
					workspaceId,
					query,
					{ regex, caseSensitive, glob: glob.trim() || undefined },
					mine.signal
				);
				if (mine.signal.aborted) return;
				grep = res;
				shownLength = askedLength;
				truncated = res.truncated;
			}
			failure = null;
			searched = true;
		} catch (err) {
			if (mine.signal.aborted) return;
			failure = err instanceof Error ? err.message : m["code.files.search_failed"]();
			searched = false;
		} finally {
			if (controller === mine) busy = false;
		}
	}

	function schedule() {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => void run(), DEBOUNCE_MS);
	}

	function setMode(next: SearchMode) {
		if (next === mode) return;
		mode = next;
		paths = [];
		grep = null;
		searched = false;
		failure = null;
		if (query.trim()) void run();
		input?.focus();
	}

	function onKey(event: KeyboardEvent) {
		if (event.key === "Escape") {
			event.preventDefault();
			onclose();
		} else if (mode === "files" && event.key === "ArrowDown") {
			event.preventDefault();
			active = Math.min(paths.length - 1, active + 1);
		} else if (mode === "files" && event.key === "ArrowUp") {
			event.preventDefault();
			active = Math.max(0, active - 1);
		} else if (event.key === "Enter") {
			event.preventDefault();
			if (mode === "files") {
				if (paths[active]) onopen(paths[active]);
			} else {
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				void run();
			}
		}
	}

	$effect(() => {
		// The toggles re-run a text search at once.
		void caseSensitive;
		void regex;
		void glob;
		if (mode === "text" && query.trim()) schedule();
	});

	const TAB =
		"flex-1 rounded-md px-2 py-1 text-xs font-medium max-sm:min-h-9 aria-selected:bg-gray-100 aria-selected:text-gray-900 text-gray-500 hover:text-gray-800 dark:aria-selected:bg-gray-700 dark:aria-selected:text-white dark:hover:text-gray-200";
	const TOGGLE =
		"flex h-7 min-w-7 items-center justify-center rounded-md border px-1.5 font-mono text-xs max-sm:h-9 max-sm:min-w-9 aria-pressed:border-blue-500 aria-pressed:bg-blue-50 aria-pressed:text-blue-700 border-gray-200 text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700 dark:aria-pressed:bg-blue-900/30 dark:aria-pressed:text-blue-200";
	const FIELD =
		"w-full rounded-md border border-gray-200 bg-white px-2 py-1.5 text-sm text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100";
</script>

<div
	class="absolute inset-0 z-20 flex min-h-0 flex-col bg-white dark:bg-gray-900"
	role="dialog"
	aria-label={m["code.files.search_open"]()}
	data-testid="file-search"
>
	<div class="flex shrink-0 items-center gap-1 border-b border-gray-200 p-2 dark:border-gray-700">
		<div class="flex min-w-0 flex-1 gap-1" role="tablist">
			<button
				type="button"
				role="tab"
				class={TAB}
				aria-selected={mode === "files"}
				data-testid="search-tab-files"
				onclick={() => setMode("files")}>{m["code.files.search_tab_files"]()}</button
			>
			<button
				type="button"
				role="tab"
				class={TAB}
				aria-selected={mode === "text"}
				data-testid="search-tab-text"
				onclick={() => setMode("text")}>{m["code.files.search_tab_text"]()}</button
			>
		</div>
		<button
			type="button"
			class="flex size-7 shrink-0 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 max-sm:size-9 dark:hover:bg-gray-700"
			aria-label={m["code.files.search_close"]()}
			title={m["code.files.search_close"]()}
			data-testid="search-close"
			onclick={onclose}
		>
			<IconClose class="size-4" />
		</button>
	</div>

	{#if !supported}
		<p class="p-4 text-sm text-gray-600 dark:text-gray-300" data-testid="search-unsupported">
			{m["code.files.search_unsupported"]()}
		</p>
	{:else}
		<div class="flex shrink-0 flex-col gap-2 border-b border-gray-200 p-2 dark:border-gray-700">
			<div class="flex items-center gap-1">
				<input
					bind:this={input}
					bind:value={query}
					type="text"
					class={FIELD}
					autocomplete="off"
					autocapitalize="off"
					spellcheck="false"
					enterkeyhint={mode === "files" ? "go" : "search"}
					placeholder={mode === "files"
						? m["code.files.search_files_placeholder"]()
						: m["code.files.search_text_placeholder"]()}
					aria-label={mode === "files"
						? m["code.files.search_files_placeholder"]()
						: m["code.files.search_text_placeholder"]()}
					data-testid="search-input"
					oninput={schedule}
					onkeydown={onKey}
				/>
				{#if mode === "text"}
					<button
						type="button"
						class={TOGGLE}
						aria-pressed={caseSensitive}
						title={m["code.files.search_case"]()}
						aria-label={m["code.files.search_case"]()}
						data-testid="search-case"
						onclick={() => (caseSensitive = !caseSensitive)}
						>{m["code.files.search_case_short"]()}</button
					>
					<button
						type="button"
						class={TOGGLE}
						aria-pressed={regex}
						title={m["code.files.search_regex"]()}
						aria-label={m["code.files.search_regex"]()}
						data-testid="search-regex"
						onclick={() => (regex = !regex)}>.*</button
					>
				{/if}
			</div>
			{#if mode === "text"}
				<input
					bind:value={glob}
					type="text"
					class={FIELD}
					autocomplete="off"
					autocapitalize="off"
					spellcheck="false"
					placeholder={m["code.files.search_glob_placeholder"]()}
					aria-label={m["code.files.search_glob_placeholder"]()}
					data-testid="search-glob"
					onkeydown={onKey}
				/>
			{/if}
		</div>

		<div class="min-h-0 flex-1 overflow-auto" data-testid="search-results">
			{#if failure}
				<p class="p-3 text-sm text-red-600 dark:text-red-400" role="alert">
					{m["code.files.search_failed_reason"]({ reason: failure })}
				</p>
			{:else if mode === "files" && paths.length > 0}
				<ul role="listbox" aria-label={m["code.files.search_tab_files"]()}>
					{#each paths as path, i (path)}
						{@const part = splitPath(path)}
						<li role="option" aria-selected={i === active}>
							<button
								type="button"
								class="flex min-h-8 w-full items-center gap-2 px-3 py-1 text-left text-sm hover:bg-gray-100 max-sm:min-h-11 dark:hover:bg-gray-800 {i ===
								active
									? 'bg-gray-100 dark:bg-gray-800'
									: ''}"
								data-testid="search-file"
								onclick={() => onopen(path)}
								onmousemove={() => (active = i)}
							>
								<IconDocument class="size-3.5 shrink-0 text-gray-400" />
								<span class="shrink-0 text-gray-900 dark:text-gray-100">{part.name}</span>
								{#if part.dir}
									<span class="min-w-0 truncate text-xs text-gray-500" dir="ltr">{part.dir}</span>
								{/if}
							</button>
						</li>
					{/each}
				</ul>
			{:else if mode === "text" && groups.length > 0}
				<ul>
					{#each groups as group (group.path)}
						{@const part = splitPath(group.path)}
						<li data-testid="search-group">
							<div
								class="sticky top-0 flex items-center gap-2 bg-gray-50 px-3 py-1 text-xs dark:bg-gray-800"
							>
								<span class="shrink-0 font-medium text-gray-900 dark:text-gray-100"
									>{part.name}</span
								>
								{#if part.dir}
									<span class="min-w-0 flex-1 truncate text-gray-500">{part.dir}</span>
								{:else}
									<span class="flex-1"></span>
								{/if}
								<span class="shrink-0 text-gray-500">{formatNumber(group.matches.length)}</span>
							</div>
							<ul>
								{#each group.matches as hit (hit.line + ":" + hit.column)}
									{@const s = snippet(hit.text, hit.column, shownLength)}
									<li>
										<button
											type="button"
											class="flex min-h-7 w-full items-baseline gap-2 px-3 py-0.5 text-left font-mono text-xs hover:bg-gray-100 max-sm:min-h-11 max-sm:items-center dark:hover:bg-gray-800"
											data-testid="search-hit"
											onclick={() => onopen(hit.path, hit.line)}
										>
											<span
												class="w-8 shrink-0 text-right text-gray-400"
												aria-label={m["code.files.search_line"]({ line: hit.line })}
												>{hit.line}</span
											>
											<span
												class="min-w-0 flex-1 truncate whitespace-pre text-gray-700 dark:text-gray-300"
												>{#if s.cut}…{/if}{s.before}<mark
													class="rounded-sm bg-amber-200 text-inherit dark:bg-amber-700/60"
													>{s.hit}</mark
												>{s.after}</span
											>
										</button>
									</li>
								{/each}
							</ul>
						</li>
					{/each}
				</ul>
			{:else if busy}
				<p class="p-3 text-sm text-gray-500">{m["code.files.search_searching"]()}</p>
			{:else if searched}
				<p class="p-3 text-sm text-gray-500" data-testid="search-none">
					{mode === "files"
						? m["code.files.search_none_files"]()
						: m["code.files.search_none_text"]()}
				</p>
			{/if}
			{#if truncated && !failure && (paths.length > 0 || groups.length > 0)}
				<p class="p-3 text-xs text-gray-500" data-testid="search-truncated">
					{m["code.files.search_truncated"]()}
				</p>
			{/if}
		</div>
	{/if}
</div>
