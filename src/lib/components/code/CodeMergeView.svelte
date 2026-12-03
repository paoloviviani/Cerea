<!--
	Two texts compared in CodeMirror (@codemirror/merge, ADR 0135 part 4): side by
	side where there is room, one column with the removed lines inline where
	there is not (a phone, or a narrow side pane). The width of the view itself
	decides, not the window: the Files pane is often a third of a wide screen.
	Read-only; the editor's "Compare" (the file against its last save), the git
	panel's diff and the review pane's per-file view all use it.

	CodeMirror and the merge extension load on first use (the same chunk the
	editor uses), so the chat bundle does not grow.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { onDestroy } from "svelte";
	import { editorTheme } from "./codeEditorTheme";

	interface Props {
		/** The text on the left (or the removed lines): what it was. */
		original: string;
		/** The text on the right: what it is. */
		modified: string;
		/** Picks the syntax by file name. */
		path: string;
		/** "auto" is side by side from `sideMinWidth` px of width. */
		layout?: "auto" | "side" | "unified";
		sideMinWidth?: number;
		/** Names the two sides above a side-by-side view. */
		originalLabel?: string;
		modifiedLabel?: string;
		/** Fold long runs of unchanged lines. */
		collapseUnchanged?: boolean;
	}

	let {
		original,
		modified,
		path,
		layout = "auto",
		sideMinWidth = 640,
		originalLabel = "",
		modifiedLabel = "",
		collapseUnchanged = true,
	}: Props = $props();

	let host = $state<HTMLDivElement>();
	let width = $state(0);
	let side = $derived(layout === "side" || (layout === "auto" && width >= sideMinWidth));
	let ready = $state(false);
	let destroy: (() => void) | null = null;
	let token = 0;

	$effect(() => {
		const parent = host;
		const a = original;
		const b = modified;
		const name = path;
		const sideBySide = side;
		const fold = collapseUnchanged;
		// Nothing to build until the first measure says which layout.
		if (!parent || (layout === "auto" && width === 0)) return;
		const mine = ++token;
		void (async () => {
			const [cmView, cmState, cmLanguage, cmData, cmMerge] = await Promise.all([
				import("@codemirror/view"),
				import("@codemirror/state"),
				import("@codemirror/language"),
				import("@codemirror/language-data"),
				import("@codemirror/merge"),
			]);
			const description = cmLanguage.LanguageDescription.matchFilename(cmData.languages, name);
			const language = description ? await description.load().catch(() => null) : null;
			if (mine !== token) return;
			destroy?.();
			destroy = null;
			parent.replaceChildren();
			const dark = document.documentElement.classList.contains("dark");
			const common = [
				cmView.lineNumbers(),
				cmState.EditorState.readOnly.of(true),
				cmView.EditorView.editable.of(false),
				cmView.EditorView.darkTheme.of(dark),
				cmLanguage.syntaxHighlighting(cmLanguage.defaultHighlightStyle, { fallback: true }),
				editorTheme(cmView),
				...(language ? [language] : []),
			];
			const collapse = fold ? { margin: 3, minSize: 6 } : undefined;
			if (sideBySide) {
				const merge = new cmMerge.MergeView({
					a: { doc: a, extensions: common },
					b: { doc: b, extensions: common },
					parent,
					highlightChanges: true,
					gutter: true,
					collapseUnchanged: collapse,
				});
				destroy = () => merge.destroy();
			} else {
				const view = new cmView.EditorView({
					parent,
					state: cmState.EditorState.create({
						doc: b,
						extensions: [
							...common,
							cmMerge.unifiedMergeView({
								original: a,
								mergeControls: false,
								highlightChanges: true,
								gutter: true,
								collapseUnchanged: collapse,
							}),
						],
					}),
				});
				destroy = () => view.destroy();
			}
			ready = true;
		})();
	});

	onDestroy(() => {
		token += 1;
		destroy?.();
		destroy = null;
	});
</script>

<div class="min-w-0" data-testid="merge-view" data-layout={side ? "side" : "unified"}>
	{#if originalLabel || modifiedLabel}
		{#if side}
			<div
				class="grid grid-cols-2 border-b border-line text-xs text-ink-muted"
				data-testid="merge-labels"
			>
				<span class="truncate px-2 py-1">{originalLabel}</span>
				<span class="truncate border-l border-line px-2 py-1">{modifiedLabel}</span>
			</div>
		{:else}
			<!-- One column: the removed lines are inline, so say which side is which. -->
			<p class="border-b border-line px-2 py-1 text-xs text-ink-muted" data-testid="merge-labels">
				{originalLabel} → {modifiedLabel}
			</p>
		{/if}
	{/if}
	<div
		bind:this={host}
		bind:clientWidth={width}
		class="min-w-0 overflow-auto text-ink"
		data-ready={ready ? "true" : undefined}
		aria-label={m["code.merge.label"]()}
	></div>
</div>
