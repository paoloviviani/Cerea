<!--
	The small git panel of the Files pane (ADR 0135 part 4): the branch (switch
	or create one), what is staged and what is changed, a file's diff in the
	same compare view the editor uses, stage and unstage, and a commit with a
	message. It is a view over `git.*` machine ops (PROTOCOL.md §9.3): nothing
	here pushes, pulls or reaches a remote, and a commit is made as the git
	user the computer is set up with. Writes follow the machine's save policy
	(`writable`); with it off the panel only shows. A galopin without the `git`
	capability, or a folder that is not a repository, gets one plain message.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { onMount, untrack } from "svelte";
	import IconBranch from "~icons/carbon/branch";
	import IconAdd from "~icons/carbon/add";
	import IconSubtract from "~icons/carbon/subtract";
	import IconArrowLeft from "~icons/carbon/arrow-left";
	import IconRenew from "~icons/carbon/renew";
	import CodeMergeView from "./CodeMergeView.svelte";
	import {
		gitBranches,
		gitCommit,
		gitDiff,
		gitStage,
		gitStatus,
		gitSwitchBranch,
		gitUnstage,
		GitCommitError,
	} from "$lib/codeApi";
	import type { GitBranchResult, GitDiffResult, GitStatusResult } from "$lib/types/machineProtocol";
	import { gitChangeGroups, gitLetter } from "$lib/utils/codeGit";

	interface Props {
		deviceId: string;
		workspaceId: string;
		/** This galopin has `git`. Without it the panel says to update. */
		capable?: boolean;
		/** The repository may be changed: stage, commit and branch need the same
		 * switches as saving a file. */
		writable?: boolean;
		/** Why changes are off, shown when `writable` is false. */
		blockedNote?: string | null;
		/** Bumped by the pane when something changed on disk. */
		refreshKey?: number;
		/** Open a file in the editor. */
		onopenfile?: (path: string) => void;
		/** The repository changed (a stage, a commit, a branch): the tree and the
		 * open files should look again. */
		onchanged?: () => void;
	}

	let {
		deviceId,
		workspaceId,
		capable = false,
		writable = false,
		blockedNote = null,
		refreshKey = 0,
		onopenfile,
		onchanged,
	}: Props = $props();

	let status = $state<GitStatusResult | null>(null);
	let branches = $state<GitBranchResult | null>(null);
	let problem = $state<string | null>(null);
	let loading = $state(false);
	let busy = $state(false);
	let actionError = $state<string | null>(null);
	let notice = $state<string | null>(null);
	/** What the hooks printed: of a commit that went through, or of one they stopped. */
	let hookOutput = $state<string | null>(null);
	let message = $state("");
	let newBranch = $state<string | null>(null);

	let groups = $derived(gitChangeGroups(status?.entries ?? []));

	/** The file whose two sides are shown, and what they are. */
	let diff = $state<{ path: string; staged: boolean } | null>(null);
	let diffResult = $state<GitDiffResult | null>(null);
	let diffError = $state<string | null>(null);
	let diffLoading = $state(false);

	function messageOf(err: unknown, fallback: string): string {
		return err instanceof Error && err.message ? err.message : fallback;
	}

	async function load() {
		if (!capable) return;
		loading = true;
		try {
			const [s, b] = await Promise.all([
				gitStatus(deviceId, workspaceId),
				gitBranches(deviceId, workspaceId),
			]);
			status = s;
			branches = b;
			problem = null;
		} catch (err) {
			status = null;
			branches = null;
			problem = messageOf(err, m["code.git.could_not_load"]());
		} finally {
			loading = false;
		}
		if (diff) void loadDiff();
	}

	async function loadDiff() {
		const want = diff;
		if (!want) return;
		diffLoading = true;
		diffError = null;
		try {
			const res = await gitDiff(deviceId, workspaceId, want.path, want.staged);
			if (diff === want) diffResult = res;
		} catch (err) {
			if (diff === want) {
				diffResult = null;
				diffError = messageOf(err, m["code.git.could_not_load_diff"]());
			}
		} finally {
			if (diff === want) diffLoading = false;
		}
	}

	function showDiff(path: string, staged: boolean) {
		diff = { path, staged };
		diffResult = null;
		void loadDiff();
	}

	/** One write: busy while it runs, the panel re-read after, the pane told. */
	async function act(run: () => Promise<unknown>, done?: string) {
		if (busy) return;
		busy = true;
		actionError = null;
		notice = null;
		hookOutput = null;
		try {
			await run();
			if (done) notice = done;
			await load();
			onchanged?.();
		} catch (err) {
			actionError = messageOf(err, m["code.git.action_failed"]());
			if (err instanceof GitCommitError) hookOutput = err.output;
			await load();
			// A hook may have rewritten files before it failed.
			onchanged?.();
		} finally {
			busy = false;
		}
	}

	const stage = (paths: string[]) => act(() => gitStage(deviceId, workspaceId, paths));
	const unstage = (paths: string[]) => act(() => gitUnstage(deviceId, workspaceId, paths));

	async function commit() {
		const text = message.trim();
		if (!text) return;
		await act(async () => {
			const res = await gitCommit(deviceId, workspaceId, text);
			message = "";
			notice = m["code.git.committed"]({ id: res.commit.slice(0, 7) });
			hookOutput = res.output ? res.output : null;
		});
	}

	async function switchTo(name: string) {
		if (!name || name === branches?.current) return;
		await act(() => gitSwitchBranch(deviceId, workspaceId, "switch", name));
	}

	async function createBranch() {
		const name = (newBranch ?? "").trim();
		if (!name) return;
		await act(async () => {
			await gitSwitchBranch(deviceId, workspaceId, "create", name);
			newBranch = null;
		});
	}

	onMount(() => {
		void load();
	});
	let loadedKey = untrack(() => refreshKey);
	$effect(() => {
		if (refreshKey === loadedKey) return;
		loadedKey = refreshKey;
		untrack(() => void load());
	});

	const BUTTON =
		"rounded-md border border-gray-200 px-2 py-0.5 text-xs hover:bg-gray-50 disabled:opacity-50 max-sm:min-h-9 dark:border-gray-600 dark:hover:bg-gray-700";
	const ROW_BUTTON =
		"flex size-6 shrink-0 items-center justify-center rounded-md text-gray-600 hover:bg-gray-100 disabled:opacity-40 max-sm:size-9 dark:text-gray-300 dark:hover:bg-gray-700";
</script>

<div class="flex h-full min-h-0 flex-col text-xs" data-testid="git-panel">
	{#if !capable}
		<p class="p-4 text-sm text-gray-500" data-testid="git-update">
			{m["code.git.update_galopin"]()}
		</p>
	{:else if diff}
		<div
			class="flex shrink-0 items-center gap-2 border-b border-gray-200 px-3 py-1.5 dark:border-gray-700"
		>
			<button
				type="button"
				class="flex items-center gap-1 text-gray-600 hover:text-gray-900 max-sm:min-h-9 dark:text-gray-300 dark:hover:text-white"
				data-testid="git-diff-back"
				onclick={() => {
					diff = null;
					diffResult = null;
				}}
			>
				<IconArrowLeft class="size-3.5" />
				{m["code.git.back"]()}
			</button>
			<span
				class="min-w-0 flex-1 truncate font-mono text-gray-600 dark:text-gray-300"
				title={diff.path}>{diff.path}</span
			>
			{#if onopenfile}
				<button type="button" class={BUTTON} onclick={() => diff && onopenfile?.(diff.path)}
					>{m["code.git.open_file"]()}</button
				>
			{/if}
		</div>
		<div class="min-h-0 flex-1 overflow-auto" data-testid="git-diff">
			{#if diffLoading && !diffResult}
				<p class="p-4 text-gray-400">{m["code.git.loading_diff"]()}</p>
			{:else if diffError}
				<p class="p-4 text-red-600 dark:text-red-400" role="alert">{diffError}</p>
			{:else if diffResult?.binary}
				<p class="p-4 text-gray-500">{m["code.git.binary"]()}</p>
			{:else if diffResult}
				<CodeMergeView
					original={diffResult.base}
					modified={diffResult.current}
					path={diffResult.path}
					originalLabel={diffResult.baseName === "HEAD"
						? m["code.git.side_head"]()
						: m["code.git.side_staged"]()}
					modifiedLabel={diffResult.staged
						? m["code.git.side_staged"]()
						: m["code.git.side_working"]()}
				/>
			{/if}
		</div>
	{:else}
		<div
			class="flex shrink-0 flex-wrap items-center gap-2 border-b border-gray-200 px-3 py-1.5 dark:border-gray-700"
		>
			<IconBranch class="size-3.5 shrink-0 text-gray-500" />
			{#if branches}
				<select
					class="max-w-full min-w-0 flex-1 rounded-md border border-gray-200 bg-transparent px-1.5 py-1 text-xs max-sm:min-h-9 max-sm:text-base dark:border-gray-600"
					aria-label={m["code.git.branch_label"]()}
					data-testid="git-branch"
					value={branches.current}
					disabled={busy || !writable}
					onchange={(e) => switchTo(e.currentTarget.value)}
				>
					{#if branches.detached}
						<option value="" selected>{m["code.git.detached"]()}</option>
					{/if}
					{#each branches.branches as b (b.name)}
						<option value={b.name}>{b.name}</option>
					{/each}
				</select>
				{#if writable}
					<button
						type="button"
						class={BUTTON}
						data-testid="git-new-branch"
						disabled={busy}
						onclick={() => (newBranch = newBranch === null ? "" : null)}
						>{m["code.git.new_branch"]()}</button
					>
				{/if}
			{:else}
				<span class="flex-1 text-gray-500">{loading ? m["code.git.loading"]() : ""}</span>
			{/if}
			<button
				type="button"
				class={ROW_BUTTON}
				title={m["code.files.refresh"]()}
				aria-label={m["code.files.refresh_label"]()}
				onclick={load}
			>
				<IconRenew class="size-3.5 {loading ? 'animate-spin' : ''}" />
			</button>
		</div>
		{#if newBranch !== null && writable}
			<form
				class="flex shrink-0 items-center gap-2 border-b border-gray-200 px-3 py-1.5 dark:border-gray-700"
				onsubmit={(e) => {
					e.preventDefault();
					void createBranch();
				}}
			>
				<input
					class="min-w-0 flex-1 rounded-md border border-gray-200 bg-transparent px-2 py-1 max-sm:min-h-9 max-sm:text-base dark:border-gray-600"
					placeholder={m["code.git.branch_name"]()}
					aria-label={m["code.git.branch_name"]()}
					data-testid="git-branch-name"
					bind:value={newBranch}
				/>
				<button
					type="submit"
					class="{BUTTON} font-medium"
					data-testid="git-create-branch"
					disabled={busy || !(newBranch ?? "").trim()}>{m["code.git.create_branch"]()}</button
				>
			</form>
		{/if}

		{#if problem}
			<p class="p-4 text-sm text-gray-500" data-testid="git-problem">{problem}</p>
		{:else if status}
			<div class="min-h-0 flex-1 overflow-auto">
				{#if !writable && blockedNote}
					<p
						class="border-b border-gray-200 px-3 py-2 text-gray-500 dark:border-gray-700"
						data-testid="git-read-only"
					>
						{blockedNote}
					</p>
				{/if}
				{#if status.entries.length === 0}
					<p class="p-4 text-sm text-gray-500" data-testid="git-clean">{m["code.git.clean"]()}</p>
				{/if}
				{#each [{ id: "staged", title: m["code.git.staged"](), rows: groups.staged }, { id: "changes", title: m["code.git.changes"](), rows: groups.changes }] as group (group.id)}
					{#if group.rows.length > 0}
						<section data-testid="git-{group.id}">
							<div
								class="flex items-center gap-2 bg-gray-50 px-3 py-1 font-medium text-gray-600 dark:bg-gray-800 dark:text-gray-300"
							>
								<span class="flex-1">{group.title} ({group.rows.length})</span>
								{#if writable}
									<button
										type="button"
										class="text-gray-500 hover:underline disabled:opacity-50 max-sm:min-h-9"
										data-testid="git-{group.id}-all"
										disabled={busy}
										onclick={() =>
											group.id === "staged"
												? unstage(group.rows.map((r) => r.path))
												: stage(group.rows.map((r) => r.path))}
										>{group.id === "staged"
											? m["code.git.unstage_all"]()
											: m["code.git.stage_all"]()}</button
									>
								{/if}
							</div>
							<ul>
								{#each group.rows as row (row.path)}
									<li
										class="flex items-center gap-1 border-b border-gray-100 px-3 dark:border-gray-800"
										data-testid="git-file"
										data-path={row.path}
										data-state={group.id}
									>
										<span
											class="w-4 shrink-0 text-center font-mono font-medium {row.letter === 'D'
												? 'text-red-600 dark:text-red-400'
												: row.letter === 'M'
													? 'text-amber-600 dark:text-amber-400'
													: 'text-green-700 dark:text-green-400'}"
											title={gitLetter(row.letter)}>{row.letter}</span
										>
										<button
											type="button"
											class="min-w-0 flex-1 truncate py-1.5 text-left font-mono hover:underline max-sm:min-h-10"
											title={row.path}
											onclick={() => showDiff(row.path, group.id === "staged")}>{row.path}</button
										>
										{#if writable}
											<button
												type="button"
												class={ROW_BUTTON}
												data-testid={group.id === "staged" ? "git-unstage" : "git-stage"}
												title={group.id === "staged"
													? m["code.git.unstage"]()
													: m["code.git.stage"]()}
												aria-label={group.id === "staged"
													? m["code.git.unstage_file"]({ name: row.path })
													: m["code.git.stage_file"]({ name: row.path })}
												disabled={busy}
												onclick={() =>
													group.id === "staged" ? unstage([row.path]) : stage([row.path])}
											>
												{#if group.id === "staged"}<IconSubtract class="size-3.5" />{:else}<IconAdd
														class="size-3.5"
													/>{/if}
											</button>
										{/if}
									</li>
								{/each}
							</ul>
						</section>
					{/if}
				{/each}
				{#if status.truncated}
					<p class="px-3 py-2 text-gray-500">{m["code.git.truncated"]()}</p>
				{/if}
			</div>
			{#if writable}
				<form
					class="flex shrink-0 flex-col gap-2 border-t border-gray-200 p-3 dark:border-gray-700"
					onsubmit={(e) => {
						e.preventDefault();
						void commit();
					}}
				>
					<textarea
						class="min-h-16 w-full resize-y rounded-md border border-gray-200 bg-transparent px-2 py-1.5 max-sm:text-base dark:border-gray-600"
						rows="2"
						placeholder={m["code.git.message_placeholder"]()}
						aria-label={m["code.git.message_label"]()}
						data-testid="git-message"
						bind:value={message}
					></textarea>
					{#if hookOutput}
						<div data-testid="git-hook-output">
							<p class="mb-1 text-gray-500">
								{actionError ? m["code.git.hook_output_failed"]() : m["code.git.hook_output"]()}
							</p>
							<pre
								class="max-h-48 overflow-auto rounded-md border border-gray-200 bg-gray-50 p-2 font-mono text-[11px] leading-snug break-words whitespace-pre-wrap dark:border-gray-600 dark:bg-gray-800">{hookOutput}</pre>
						</div>
					{/if}
					<div class="flex items-center gap-2">
						<span class="min-w-0 flex-1 text-gray-500">
							{#if actionError}
								<span class="text-red-600 dark:text-red-400" role="alert" data-testid="git-error"
									>{actionError}</span
								>
							{:else if notice}
								<span data-testid="git-notice">{notice}</span>
							{:else if groups.staged.length === 0}
								{m["code.git.nothing_staged"]()}
							{/if}
						</span>
						<button
							type="submit"
							class="{BUTTON} font-medium"
							data-testid="git-commit"
							disabled={busy || groups.staged.length === 0 || !message.trim()}
							>{m["code.git.commit"]()}</button
						>
					</div>
				</form>
			{:else if actionError}
				<p class="px-3 py-2 text-red-600 dark:text-red-400" role="alert" data-testid="git-error">
					{actionError}
				</p>
			{/if}
		{:else if loading}
			<p class="p-4 text-gray-400">{m["code.git.loading"]()}</p>
		{/if}
	{/if}
</div>
