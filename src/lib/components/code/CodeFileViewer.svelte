<!--
	One file's text in CodeMirror 6 (the /code explorer, ADR 0090): read-only,
	and an editor when the file may be saved (issue #69). CodeMirror and the
	file's language are imported on first use, so the chat bundle does not grow.

	Edit turns the view editable, with a dirty marker, Save (also Ctrl/Cmd-S)
	and Discard. The parent does the saving (`onsave`), so it keeps the file's
	revision: a save that finds the file changed on disk reports a conflict, and
	this view offers Reload (drop the edits, show what is on disk) or Overwrite
	(save again over it). A text file that cannot be saved here (over 1 MiB, or
	only partly loaded) stays read-only with `readOnlyReason` shown in place of
	the Edit button. The parent mounts one per file ({#key path}), so editing
	never carries over to another file.

	ADR 0135 part 4: the editor has find and replace and go to line
	(@codemirror/search; Ctrl/Cmd-F, Ctrl/Cmd-G, and buttons for a phone),
	multiple cursors, bracket matching and closing, folding, indentation
	guides, highlighted selection matches and completion from the words of the
	open file and the language's keywords (@codemirror/autocomplete: no
	network, no model). "Compare" shows the edits against the last save, side
	by side (CodeMergeView). The tabs keep a file's unsaved text across a
	switch: `draft` is bound out, `resume` starts the editor with it again.
-->
<script lang="ts" module>
	/** What a save came to: the file is on disk, or it changed there first. */
	export type SaveOutcome = "saved" | "conflict";
</script>

<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { onDestroy, untrack } from "svelte";
	import type { EditorView } from "@codemirror/view";
	import IconSearch from "~icons/carbon/search";
	import IconCompare from "~icons/carbon/compare";
	import IconGoTo from "~icons/carbon/list-numbered";
	import CodeMergeView from "./CodeMergeView.svelte";
	import { editorTheme, themedHighlighting } from "./codeEditorTheme";
	import { sidePane } from "$lib/stores/sidePane.svelte";
	import { useIsDesktop } from "$lib/utils/isDesktop.svelte";

	interface Props {
		/** Workspace-relative path: picks the syntax by file name. */
		path: string;
		content: string;
		/** Whether files may be saved here at all (the deployment, the
		 * machine's policy and its galopin all allow it). */
		writable?: boolean;
		/** Why this file stays read-only although files may be saved, or null. */
		readOnlyReason?: string | null;
		/** Saves `text`; `overwrite` saves over the change on disk the last save
		 * reported. Throws for any other failure (its message is shown). */
		onsave?: (text: string, overwrite: boolean) => Promise<SaveOutcome>;
		/** Re-reads the file from disk (the conflict's Reload). */
		onreload?: () => Promise<void> | void;
		/** True while there are edits not saved yet. */
		dirty?: boolean;
		/** A line to show and mark (1-based): a search hit opened the file here.
		 * `lineKey` changes for each request, so the same line can be asked twice. */
		line?: number | null;
		lineKey?: number;
		/** "Ask about this": offered while lines are selected; the lines (whole,
		 * 1-based, inclusive) and their text go to the composer. */
		onask?: (path: string, from: number, to: number, text: string) => void;
		/** The unsaved text this file had when its tab was left: the editor opens
		 * on it, already editing. */
		resume?: string | null;
		/** The unsaved text while there is any, else null (the tab keeps it). */
		draftOut?: string | null;
	}

	let {
		path,
		content,
		writable = false,
		readOnlyReason = null,
		onsave,
		onreload,
		dirty = $bindable(false),
		line = null,
		lineKey = 0,
		onask,
		resume = null,
		draftOut = $bindable(null),
	}: Props = $props();

	let host = $state<HTMLDivElement>();
	let view: EditorView | null = null;
	let viewEditable = false;
	let viewPath = "";
	let token = 0;
	/** Scrolls to and marks a line of the current view; set once the view exists. */
	let reveal: ((line: number) => void) | null = null;
	/** Open the search panel / the go to line prompt of the current view. */
	let barHeight = $state(0);
	let openFind: (() => void) | null = null;
	let openGoto: (() => void) | null = null;

	/** The text the editor first opens on, when a tab resumes unsaved edits. */
	let resumeText: string | null = untrack(() => resume);
	let editing = $state(untrack(() => resume !== null));
	/** The text in the editor while editing; null when not editing. */
	let draft = $state<string | null>(untrack(() => resume));
	/** What the editor started from, or last saved: the dirty marker's baseline. */
	let saved = $state<string | null>(untrack(() => (resume !== null ? content : null)));
	/** The edits are shown against the last save instead of in the editor. */
	let comparing = $state(false);
	const isDesktop = useIsDesktop();
	let saving = $state(false);
	let conflict = $state(false);
	let saveError = $state<string | null>(null);

	/** The lines the selection touches, or null: what "Ask about this" would send. */
	let asked = $state<{ from: number; to: number; text: string } | null>(null);
	function noteSelection(state: import("@codemirror/state").EditorState) {
		const range = state.selection.main;
		if (range.empty) {
			asked = null;
			return;
		}
		const first = state.doc.lineAt(range.from);
		// A selection that ends at the very start of a line did not touch it.
		const lastPos =
			range.to > range.from && state.doc.lineAt(range.to).from === range.to
				? range.to - 1
				: range.to;
		const last = state.doc.lineAt(lastPos);
		asked = {
			from: first.number,
			to: last.number,
			text: state.doc.sliceString(first.from, last.to),
		};
	}
	function ask() {
		if (!asked) return;
		onask?.(path, asked.from, asked.to, asked.text);
		view?.dispatch({ selection: { anchor: view.state.selection.main.head } });
		asked = null;
	}

	let canEdit = $derived(writable && !readOnlyReason && onsave !== undefined);

	$effect(() => {
		dirty = editing && draft !== null && draft !== saved;
		draftOut = dirty ? draft : null;
	});

	function stopEditing() {
		comparing = false;
		editing = false;
		draft = null;
		saved = null;
		conflict = false;
		saveError = null;
	}

	function startEditing() {
		saved = content;
		draft = content;
		conflict = false;
		saveError = null;
		editing = true;
	}

	async function save(overwrite: boolean) {
		if (!onsave || draft === null || saving) return;
		const text = draft;
		saving = true;
		saveError = null;
		try {
			const outcome = await onsave(text, overwrite);
			if (outcome === "conflict") {
				conflict = true;
			} else {
				conflict = false;
				saved = text;
				// Back to the text, so typing (and Ctrl/Cmd-S) carries on after a click on Save.
				if (editing) view?.focus();
			}
		} catch (err) {
			saveError = err instanceof Error ? err.message : m["code.files.edit.save_failed"]();
		} finally {
			saving = false;
		}
	}

	async function reload() {
		stopEditing();
		await onreload?.();
	}

	$effect(() => {
		const name = path;
		const parent = host;
		const editable = editing;
		// While editing, the editor holds the text; outside it, the file's.
		const doc = editable ? (resumeText ?? saved ?? content) : content;
		if (!parent) return;
		if (view && viewEditable === editable && viewPath === name) {
			// Still editing the same file: a save, or the parent echoing the saved
			// text back, must not rebuild the editor and lose the cursor.
			if (editable) return;
			if (view.state.doc.toString() === doc) return;
		}
		const mine = ++token;
		void (async () => {
			const [
				cmView,
				cmState,
				cmLanguage,
				cmData,
				cmCommands,
				cmSearch,
				cmComplete,
				cmIndent,
				cmOneDark,
			] = await Promise.all([
				import("@codemirror/view"),
				import("@codemirror/state"),
				import("@codemirror/language"),
				import("@codemirror/language-data"),
				import("@codemirror/commands"),
				import("@codemirror/search"),
				import("@codemirror/autocomplete"),
				import("@replit/codemirror-indentation-markers"),
				import("@codemirror/theme-one-dark"),
			]);
			const description = cmLanguage.LanguageDescription.matchFilename(cmData.languages, name);
			const language = description ? await description.load().catch(() => null) : null;
			if (mine !== token) return;
			view?.destroy();
			viewEditable = editable;
			viewPath = name;
			// The marked line of a search hit: one line decoration, set by an effect.
			const setHit = cmState.StateEffect.define<number | null>();
			const hitField = cmState.StateField.define({
				create: () => cmView.Decoration.none,
				update(value, tr) {
					for (const effect of tr.effects) {
						if (effect.is(setHit)) {
							return effect.value === null
								? cmView.Decoration.none
								: cmView.Decoration.set([
										cmView.Decoration.line({ class: "cm-hit-line" }).range(effect.value),
									]);
						}
					}
					return value.map(tr.changes);
				},
				provide: (field) => cmView.EditorView.decorations.from(field),
			});
			view = new cmView.EditorView({
				parent,
				state: cmState.EditorState.create({
					doc,
					extensions: [
						// Ours first: Ctrl/Cmd-S saves, Ctrl/Cmd-G is "go to line" (find next is
						// F3 and Enter in the panel), whatever the standard keys below say.
						cmView.keymap.of([
							...(editable
								? [
										{
											key: "Mod-s",
											preventDefault: true,
											// During a conflict the choice is the buttons' to make.
											run: () => {
												if (!conflict) void save(false);
												return true;
											},
										},
									]
								: []),
							{ key: "Mod-g", preventDefault: true, run: cmSearch.gotoLine },
						]),
						cmView.lineNumbers(),
						cmView.highlightActiveLineGutter(),
						cmView.highlightActiveLine(),
						cmView.drawSelection(),
						cmView.dropCursor(),
						cmView.rectangularSelection(),
						cmView.crosshairCursor(),
						cmState.EditorState.allowMultipleSelections.of(true),
						cmLanguage.foldGutter(),
						cmLanguage.bracketMatching(),
						cmLanguage.indentOnInput(),
						cmIndent.indentationMarkers({ hideFirstIndent: true }),
						cmSearch.search({ top: true }),
						cmSearch.highlightSelectionMatches(),
						cmState.EditorState.phrases.of({
							Find: m["code.editor.find"](),
							Replace: m["code.editor.replace"](),
							next: m["code.editor.next"](),
							previous: m["code.editor.previous"](),
							all: m["code.editor.all"](),
							"match case": m["code.editor.match_case"](),
							regexp: m["code.editor.regexp"](),
							"by word": m["code.editor.by_word"](),
							replace: m["code.editor.replace_one"](),
							"replace all": m["code.editor.replace_all"](),
							close: m["code.editor.close_search"](),
							"Go to line": m["code.editor.goto_line"](),
							go: m["code.editor.go"](),
						}),
						cmState.EditorState.readOnly.of(!editable),
						cmView.EditorView.editable.of(editable),
						hitField,
						cmView.EditorView.updateListener.of((update) => {
							if (update.selectionSet || update.docChanged) noteSelection(update.state);
						}),
						...(editable
							? [
									// Undo/redo (Mod-z, Mod-Shift-z / Mod-y) and the standard
									// editing keys (indent, line moves, selection): an editor
									// without them is a trap. Discard stays the way back to the
									// saved text.
									cmCommands.history(),
									cmComplete.closeBrackets(),
									// Words from this file, and the language's own completions
									// (keywords and the like) when it ships any. Nothing leaves the page.
									cmComplete.autocompletion({ icons: false }),
									cmState.EditorState.languageData.of(() => [
										{ autocomplete: cmComplete.completeAnyWord },
									]),
									cmView.keymap.of([
										...cmComplete.closeBracketsKeymap,
										...cmComplete.completionKeymap,
										...cmSearch.searchKeymap,
										...cmLanguage.foldKeymap,
										...cmCommands.defaultKeymap,
										...cmCommands.historyKeymap,
										cmCommands.indentWithTab,
									]),
									cmView.EditorView.updateListener.of((update) => {
										if (update.docChanged) draft = update.state.doc.toString();
									}),
								]
							: [
									cmView.keymap.of([
										...cmSearch.searchKeymap,
										...cmLanguage.foldKeymap,
										...cmCommands.defaultKeymap,
									]),
								]),
						themedHighlighting(cmView, cmLanguage, cmOneDark),
						editorTheme(cmView),
						...(language ? [language] : []),
					],
				}),
			});
			resumeText = null;
			openFind = () => {
				if (view) {
					view.focus();
					cmSearch.openSearchPanel(view);
				}
			};
			openGoto = () => {
				if (view) {
					view.focus();
					cmSearch.gotoLine(view);
				}
			};
			const built = view;
			reveal = (target: number) => {
				const doc = built.state.doc;
				const at = doc.line(Math.max(1, Math.min(target, doc.lines)));
				built.dispatch({
					selection: { anchor: at.from },
					effects: [setHit.of(at.from), cmView.EditorView.scrollIntoView(at.from, { y: "center" })],
				});
			};
			if (line) reveal(line);
			if (editable) view.focus();
		})();
	});

	// A hit opened on a file already shown, or the same line asked again.
	$effect(() => {
		void lineKey;
		const target = line;
		if (target && reveal) reveal(target);
	});

	onDestroy(() => {
		token += 1;
		view?.destroy();
		view = null;
	});

	const BUTTON =
		"rounded-md border border-gray-200 px-2 py-0.5 hover:bg-gray-50 disabled:opacity-50 max-sm:min-h-9 dark:border-gray-600 dark:hover:bg-gray-700";
	const ICON_BUTTON =
		"flex size-6 items-center justify-center rounded-md text-gray-600 hover:bg-gray-100 disabled:opacity-40 max-sm:size-9 dark:text-gray-300 dark:hover:bg-gray-700";
</script>

<!-- Sticky inside the pane's scroll container, so Find, Go to line, Compare, Edit and
     Save stay in reach on a long file; it takes its own row, so it covers no line. -->
<div
	class="sticky top-0 z-20 flex min-h-8 flex-wrap items-center gap-2 border-b border-gray-200 bg-surface px-2 py-1 text-xs dark:border-gray-700"
	bind:clientHeight={barHeight}
	data-testid="file-editor-bar"
>
	{#if writable && onsave && editing}
		<span class="flex min-w-0 flex-1 items-center gap-1.5 text-gray-500" data-testid="file-dirty">
			{#if dirty}
				<span class="size-2 shrink-0 rounded-full bg-amber-500" aria-hidden="true"></span>
				{m["code.files.edit.unsaved"]()}
			{:else}
				{m["code.files.edit.no_changes"]()}
			{/if}
		</span>
	{:else if writable && onsave && readOnlyReason}
		<span class="min-w-0 flex-1 text-gray-500" data-testid="file-read-only">{readOnlyReason}</span>
	{:else}
		<span class="flex-1"></span>
	{/if}
	<button
		type="button"
		class={ICON_BUTTON}
		title={m["code.editor.find_title"]()}
		aria-label={m["code.editor.find_title"]()}
		data-testid="file-find"
		onclick={() => openFind?.()}><IconSearch class="size-3.5" /></button
	>
	<button
		type="button"
		class={ICON_BUTTON}
		title={m["code.editor.goto_title"]()}
		aria-label={m["code.editor.goto_title"]()}
		data-testid="file-goto"
		onclick={() => openGoto?.()}><IconGoTo class="size-3.5" /></button
	>
	{#if writable && onsave && editing}
		<button
			type="button"
			class="{ICON_BUTTON} {comparing ? 'bg-gray-100 dark:bg-gray-700' : ''}"
			title={m["code.editor.compare_title"]()}
			aria-label={m["code.editor.compare_title"]()}
			aria-pressed={comparing}
			disabled={!dirty && !comparing}
			data-testid="file-compare"
			onclick={() => (comparing = !comparing)}><IconCompare class="size-3.5" /></button
		>
		<button
			type="button"
			class={BUTTON}
			data-testid="file-discard"
			disabled={saving}
			onclick={stopEditing}>{m["code.files.edit.discard"]()}</button
		>
		<button
			type="button"
			class="{BUTTON} font-medium"
			data-testid="file-save"
			title={m["code.files.edit.save_title"]()}
			disabled={saving || !dirty || conflict}
			onclick={() => save(false)}
			>{saving ? m["code.files.edit.saving"]() : m["code.files.edit.save"]()}</button
		>
	{:else if writable && onsave && canEdit}
		<button type="button" class={BUTTON} data-testid="file-edit" onclick={startEditing}
			>{m["code.files.edit.edit"]()}</button
		>
	{/if}
</div>
{#if writable && onsave}
	{#if conflict}
		<div
			class="flex flex-col gap-2 border-b border-amber-300 bg-amber-50 px-2 py-1.5 text-xs text-amber-900 sm:flex-row sm:items-center dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200"
			role="alert"
			data-testid="file-conflict"
		>
			<span class="min-w-0 sm:flex-1">
				<span class="font-medium">{m["code.files.edit.conflict_title"]()}</span>
				{m["code.files.edit.conflict_text"]()}
			</span>
			<span class="flex shrink-0 gap-2">
				<button
					type="button"
					class={BUTTON}
					data-testid="file-conflict-reload"
					disabled={saving}
					onclick={reload}>{m["code.files.edit.reload"]()}</button
				>
				<button
					type="button"
					class="{BUTTON} font-medium"
					data-testid="file-conflict-overwrite"
					disabled={saving}
					onclick={() => save(true)}>{m["code.files.edit.overwrite"]()}</button
				>
			</span>
		</div>
	{/if}
	{#if saveError}
		<p class="px-2 py-1 text-xs text-red-600 dark:text-red-400" role="alert">{saveError}</p>
	{/if}
{/if}
{#if onask && asked}
	<div
		class="flex items-center gap-2 border-b border-gray-200 px-2 py-1 text-xs dark:border-gray-700"
		data-testid="file-ask-bar"
	>
		<span class="min-w-0 flex-1 truncate font-mono text-gray-500">
			{asked.from === asked.to ? `${path}:${asked.from}` : `${path}:${asked.from}-${asked.to}`}
		</span>
		<button
			type="button"
			class="{BUTTON} font-medium"
			title={m["code.review.ask_title"]()}
			data-testid="file-ask"
			onclick={ask}>{m["code.files.ask_selection"]()}</button
		>
	</div>
{/if}
{#if comparing && editing}
	<div data-testid="file-compare-view">
		{#if isDesktop.current}
			<div class="flex justify-end border-b border-gray-200 px-2 py-1 text-xs dark:border-gray-700">
				<button
					type="button"
					class={BUTTON}
					aria-pressed={sidePane.isExpanded("files")}
					data-testid="file-compare-expand"
					onclick={() => sidePane.toggleExpanded("files")}
					>{sidePane.isExpanded("files")
						? m["chat.side_pane.collapse"]()
						: m["chat.side_pane.expand"]()}</button
				>
			</div>
		{/if}
		<CodeMergeView
			original={saved ?? content}
			modified={draft ?? content}
			{path}
			originalLabel={m["code.editor.compare_saved"]()}
			modifiedLabel={m["code.editor.compare_yours"]()}
		/>
	</div>
{/if}
<!-- No overflow here: the editor's panels (search, go to line) are sticky, and an
     overflow container that never scrolls would take over as their scrollport. The
     editor scrolls long lines itself. --barHeight lets the search panel stick below the bar. -->
<div
	bind:this={host}
	style="--file-bar-h: {barHeight}px"
	class="min-h-0 text-gray-800 dark:text-gray-200 {comparing && editing ? 'hidden' : ''}"
	data-testid="file-viewer"
	data-editing={editing ? "true" : undefined}
></div>
