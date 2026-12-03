<!--
	What one agent changed, file by file, through the shared diff machinery —
	housed in the chat's shared side pane (the same frame artifacts open in;
	the view mounts only while `sidePane.view` is "diff").

	The before/after pairs come from the daemon (`GET v1/agents/{id}/diff`
	through the forwarder); alignment and HTML rendering are `artifactDiff`'s
	`diffLines`/`renderDiffHtml`, the same pure util the artifact panel uses.
	The `<style>` block below is that panel's diff-view CSS, copied rather
	than imported — Svelte scopes styles per component, and these classes only
	mean anything on `renderDiffHtml` output.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { onMount, untrack } from "svelte";
	import IconDocument from "~icons/carbon/document";
	import IconRenew from "~icons/carbon/renew";
	import IconWarning from "~icons/carbon/warning-filled";
	import { getAgentDiff } from "$lib/codeApi";
	import type { CodeFileChange } from "$lib/types/CodeAgent";
	import { diffLines, diffStats, renderDiffHtml } from "$lib/utils/artifactDiff";
	import * as s from "$lib/components/overlay/styles";
	import CodeMergeView from "./CodeMergeView.svelte";

	interface Props {
		deviceId: string;
		agentId: string;
		/** Bumped by the frame's Refresh button, which lives in the pane header. */
		refreshKey?: number;
		loading?: boolean;
		/** A file is shown side by side (CodeMergeView) when the pane is wide
		 * enough (`SIDE_BY_SIDE_MIN`); narrower, and on a phone, it stays the
		 * unified listing below. False keeps the listing everywhere. */
		sideBySide?: boolean;
	}

	let {
		deviceId,
		agentId,
		refreshKey = 0,
		loading = $bindable(true),
		sideBySide = true,
	}: Props = $props();

	const SIDE_BY_SIDE_MIN = 720;
	let paneWidth = $state(0);

	let files = $state<CodeFileChange[]>([]);
	let failure = $state<string | null>(null);

	async function load() {
		loading = true;
		failure = null;
		try {
			files = (await getAgentDiff(deviceId, agentId)).files;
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
	$effect(() => {
		if (refreshKey === loadedKey) return;
		loadedKey = refreshKey;
		untrack(() => void load());
	});

	function html(file: CodeFileChange): string {
		return renderDiffHtml(diffLines(file.oldText, file.newText));
	}
</script>

<div class="flex h-full min-h-0 flex-col" bind:clientWidth={paneWidth}>
	<div class="scrollbar-custom flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
		{#if loading}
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
		{:else if files.length === 0}
			<div class={s.EMPTY}>
				<IconDocument class={s.EMPTY_ICON} />
				<p class={s.EMPTY_TITLE}>{m["code.diff.empty_title"]()}</p>
				<p class={s.EMPTY_DETAIL}>{m["code.diff.empty_detail"]()}</p>
			</div>
		{:else}
			{#each files as file (file.path)}
				{@const stats = diffStats(diffLines(file.oldText, file.newText))}
				<div class={s.card(false)}>
					<div class="flex items-center gap-2 border-b border-line px-4 py-2.5 font-mono text-xs">
						<IconDocument class="size-4 shrink-0 text-ink-muted" />
						<span class="min-w-0 flex-1 truncate text-ink">{file.path}</span>
						<span class="shrink-0 text-green-700">+{stats.added}</span>
						<span class="shrink-0 text-red-700">−{stats.removed}</span>
					</div>
					{#if sideBySide && paneWidth >= SIDE_BY_SIDE_MIN}
						<div class="max-h-96 overflow-auto" data-testid="diff-side-by-side">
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
						<!-- eslint-disable svelte/no-at-html-tags -->
						<!-- Safe by construction: `renderDiffHtml` escapes both sides (its
					     default highlighter is `escapeHtml`), so the only markup here is
					     the diff's own spans — the same contract the artifact panel relies on. -->
						<pre
							class="diff-view scrollbar-custom max-h-96 overflow-auto px-4 py-3 font-mono text-xs leading-relaxed max-sm:break-all max-sm:whitespace-pre-wrap">{@html html(
								file
							)}</pre>
					{/if}
				</div>
			{/each}
		{/if}
	</div>
</div>

<style>
	/* Diff view: background-only tint bands behind changed lines, so token
	   colors stay intact; the changed segment of a replaced line gets a
	   stronger emphasis chip. Copied from the artifact panel, which owns this
	   rendering — see `components/chat/ArtifactPanel.svelte`. */
	pre.diff-view :global(.diff-line) {
		display: inline-block;
		min-width: 100%;
		border-radius: 0.125rem;
	}
	pre.diff-view :global(.diff-add) {
		background: rgba(80, 161, 79, 0.09);
	}
	pre.diff-view :global(.diff-del) {
		background: rgba(228, 86, 73, 0.08);
	}
	pre.diff-view :global(.diff-add > .diff-sign) {
		color: #50a14f;
	}
	pre.diff-view :global(.diff-del > .diff-sign) {
		color: #e45649;
	}
	pre.diff-view :global(.diff-add .diff-emph) {
		background: rgba(80, 161, 79, 0.22);
		border-radius: 0.1875rem;
	}
	pre.diff-view :global(.diff-del .diff-emph) {
		background: rgba(228, 86, 73, 0.2);
		border-radius: 0.1875rem;
	}
	:global(.dark) pre.diff-view :global(.diff-add) {
		background: rgba(152, 195, 121, 0.1);
	}
	:global(.dark) pre.diff-view :global(.diff-del) {
		background: rgba(224, 108, 117, 0.1);
	}
	:global(.dark) pre.diff-view :global(.diff-add > .diff-sign) {
		color: #98c379;
	}
	:global(.dark) pre.diff-view :global(.diff-del > .diff-sign) {
		color: #e06c75;
	}
	:global(.dark) pre.diff-view :global(.diff-add .diff-emph) {
		background: rgba(224, 108, 117, 0.24);
	}
	:global(.dark) pre.diff-view :global(.diff-del .diff-emph) {
		background: rgba(224, 108, 117, 0.24);
	}
</style>
