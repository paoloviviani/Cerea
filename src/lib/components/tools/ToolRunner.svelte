<!--
	The body both standalone tools share: pick one file, send it, show the text that comes back.

	The tool decides what it asks for (its fields, as a snippet) and what it says about the result
	(its notes); this component does the rest: the file picker (the phone's own picker, `accept`
	narrowing it), the size check before anything is uploaded, the request, the busy and error
	states, and the result with Copy and Download. The result is the server's text as is; a very
	long one is shown cut (the page would otherwise lay out megabytes) while Copy and Download keep
	all of it.

	What is kept: every successful run on a new file is an entry of the user's history ("Recent",
	below the form: `ToolRecent.svelte`), owning the file and its results until they delete it, like a
	chat's attachments. Opening an entry shows its result again and makes it the working file: "Run
	again" sends its id, not the file, so other options need no re-upload and the same options answer
	from the stored result (`cached`, nothing billed).
-->
<script lang="ts" module>
	/** What the API answers: the text and the file's name, and whatever the tool adds. */
	export interface RunnerResult {
		text: string;
		filename: string;
		/** The stored result was used: nothing was sent or billed. */
		cached?: boolean;
		/** The entry this run is kept in, when it could be kept. */
		run?: ToolRunView | null;
	}
</script>

<script lang="ts">
	import type { Snippet } from "svelte";
	import type { ToolRunKind, ToolRunOptions, ToolRunView } from "#lib/types/ToolRun.ts";
	import ToolRecent from "./ToolRecent.svelte";
	import { v4 } from "uuid";
	import type { ExtractionItem, ToolRunDetailItem, TranscriptItem } from "#lib/api/v3/tools.ts";
	import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
	import { removeUploads, uploadAttachment, uploadsSent } from "#lib/utils/apiUpload.ts";
	import { runView, shownResult } from "./runViews.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { formatNumber } from "#lib/i18n/format.ts";
	import { downloadTextAsFile, formatFileSize } from "#lib/utils/fileBlock.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import CopyToClipBoardBtn from "#lib/components/CopyToClipBoardBtn.svelte";
	import LucideUpload from "~icons/lucide/upload";
	import LucideDownload from "~icons/lucide/download";
	import LucideCopy from "~icons/lucide/copy";

	interface Props {
		/** The API route, below `/api/v3/tools/`. */
		endpoint: "transcripts" | "extractions";
		/** The `accept` of the file input: types and extensions the picker offers. */
		accept: string;
		maxBytes: number;
		submitLabel: string;
		resultLabel: string;
		/** `data-testid` prefix. */
		id: string;
		/** Which history this runner's entries belong to. */
		tool: ToolRunKind;
		/** The first page of the user's history, from the page's load. */
		history: { runs: ToolRunView[]; nextCursor: string | null };
		/** Put an opened entry's options back in the tool's fields. */
		restore?: (options: ToolRunOptions) => void;
		/** The extra fields (language, pages, a model...) as a form row. */
		fields?: Snippet<[{ file: File | null; run: ToolRunView | null; busy: boolean }]>;
		/** What to send beside the file: the tool's field values, under the API's names. */
		values?: () => Record<string, string>;
		/** What the result says beyond the text (length, reader, a note). */
		notes?: Snippet<[RunnerResult]>;
		/** Downloads offered: the extension (with its dot) and the text's media type. */
		downloads: { ext: string; type: string }[];
		/** The name of the downloaded file from the uploaded file's. */
		downloadName?: (filename: string, ext: string) => string;
	}

	let {
		endpoint,
		accept,
		maxBytes,
		submitLabel,
		resultLabel,
		id,
		tool,
		history,
		restore,
		fields,
		values,
		notes,
		downloads,
		downloadName = (filename, ext) => `${filename.replace(/\.[^./\\]*$/, "") || "result"}${ext}`,
	}: Props = $props();

	/** The longest text drawn in the page; Copy and Download always take the whole of it. */
	const SHOWN_CHARS = 200_000;

	let input = $state<HTMLInputElement>();
	let file = $state<File | null>(null);
	let busy = $state(false);
	let failure = $state<string | null>(null);
	let result = $state<RunnerResult | null>(null);
	let controller: AbortController | undefined;
	/** The entry being worked on: its stored file is what "Run again" sends. */
	let activeRun = $state<ToolRunView | null>(null);
	let recent = $state<ReturnType<typeof ToolRecent>>();

	const limitMb = $derived(Math.floor(maxBytes / 1024 / 1024));
	const shown = $derived(result ? result.text.slice(0, SHOWN_CHARS) : "");
	const cut = $derived(result !== null && result.text.length > SHOWN_CHARS);

	function picked(event: Event) {
		const chosen = (event.currentTarget as HTMLInputElement).files?.[0] ?? null;
		result = null;
		failure = null;
		activeRun = null;
		if (chosen && chosen.size > maxBytes) {
			file = null;
			failure = m["tools.runner.too_large"]({
				name: chosen.name,
				size: formatFileSize(chosen.size),
				limit: formatNumber(limitMb),
			});
			if (input) input.value = "";
			return;
		}
		file = chosen;
	}

	async function run(event: SubmitEvent) {
		event.preventDefault();
		if ((!file && !activeRun) || busy) return;
		busy = true;
		failure = null;
		result = null;
		controller = new AbortController();
		const { signal } = controller;
		let uploadId: string | undefined;
		try {
			const source = file
				? {
						uploadId: (uploadId = await uploadAttachment(
							file,
							signal,
							v4(),
							endpoint === "transcripts" ? "recording" : undefined
						)),
					}
				: { runId: activeRun?.id };
			const body: Record<string, string | undefined> = { ...source };
			for (const [key, value] of Object.entries(values?.() ?? {})) {
				if (value) body[key] = value;
			}
			const answer = await apiV3<ExtractionItem | TranscriptItem>(`/tools/${endpoint}`, {
				method: "POST",
				body,
				signal,
			});
			if (typeof answer?.text !== "string") throw new Error();
			result = shownResult(answer);
			if (answer.run) {
				// The file now lives in its entry: the page works on that, not on the picker's copy.
				uploadsSent(uploadId ? [uploadId] : []);
				uploadId = undefined;
				activeRun = runView(answer.run);
				recent?.upsert(activeRun);
				file = null;
				if (input) input.value = "";
			}
		} catch (err) {
			// The server's sentence, where it gave one: not a proxy's or the browser's.
			if (!signal.aborted) {
				failure = err instanceof ApiV3Error && err.code ? err.message : m["tools.runner.network"]();
			}
		} finally {
			// Nothing was kept: nothing is left behind.
			if (uploadId) removeUploads([uploadId]);
			busy = false;
		}
	}

	function clear() {
		controller?.abort();
		file = null;
		activeRun = null;
		result = null;
		failure = null;
		if (input) input.value = "";
	}

	async function open(run: ToolRunView) {
		if (busy) return;
		failure = null;
		try {
			const body = await apiV3<ToolRunDetailItem>(`/tools/runs/${encodeURIComponent(run.id)}`);
			file = null;
			if (input) input.value = "";
			activeRun = runView(body.run);
			result = body.result ? shownResult(body.result) : null;
			if (!body.result) failure = m["tools.recent.unreadable"]();
			const shownKey = body.result?.key ?? activeRun.results.at(-1)?.key;
			const options = activeRun.results.find((r) => r.key === shownKey)?.options;
			if (options) restore?.(options);
		} catch (err) {
			failure = err instanceof ApiV3Error && err.code ? err.message : m["tools.runner.network"]();
			if (err instanceof ApiV3Error && err.status === 404) recent?.remove(run.id);
		}
	}

	function deleted(runId: string) {
		if (activeRun?.id !== runId) return;
		activeRun = null;
		result = null;
	}
</script>

<form class="flex flex-col gap-4" onsubmit={run} data-testid="{id}-form">
	<div class="flex flex-col gap-2">
		<div class="flex flex-wrap items-center gap-2">
			<button
				type="button"
				class={s.SECONDARY}
				disabled={busy}
				onclick={() => input?.click()}
				data-testid="{id}-choose"
			>
				<LucideUpload class="size-4" />
				{file || activeRun ? m["tools.runner.change"]() : m["tools.runner.choose"]()}
			</button>
			<span
				class="min-w-0 flex-1 truncate text-sm text-ink-muted"
				data-testid="{id}-file"
				title={file?.name ?? activeRun?.name}
			>
				{file
					? `${file.name} (${formatFileSize(file.size)})`
					: activeRun
						? `${activeRun.name} (${formatFileSize(activeRun.size)})`
						: m["tools.runner.no_file"]()}
			</span>
		</div>
		<!-- One file at a time. The picker is the phone's own; `accept` narrows it. -->
		<input
			bind:this={input}
			type="file"
			{accept}
			class="hidden"
			onchange={picked}
			data-testid="{id}-input"
		/>
	</div>

	{@render fields?.({ file, run: activeRun, busy })}

	<div class="flex flex-wrap items-center gap-2">
		<button
			type="submit"
			class={s.PRIMARY}
			disabled={(!file && !activeRun) || busy}
			data-testid="{id}-submit"
		>
			{busy
				? m["tools.runner.working"]()
				: !file && activeRun
					? m["tools.recent.run_again"]()
					: submitLabel}
		</button>
		{#if file || activeRun || result}
			<button type="button" class={s.SECONDARY} onclick={clear} data-testid="{id}-clear">
				{m["tools.runner.clear"]()}
			</button>
		{/if}
	</div>
	{#if busy}
		<p class={s.NOTICE} role="status">{m["tools.runner.working_note"]()}</p>
	{/if}
</form>

{#if failure}
	<p class="{s.ERROR} mt-4" role="alert" data-testid="{id}-error">{failure}</p>
{/if}

{#if result}
	<section class="mt-6 flex min-w-0 flex-col gap-3" data-testid="{id}-result" aria-live="polite">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h2 class="text-sm font-medium text-ink">{resultLabel}</h2>
			<div class="flex flex-wrap gap-2">
				<CopyToClipBoardBtn value={result.text} classNames={s.CARD_ACTION}>
					<span class="flex items-center gap-1.5" data-testid="{id}-copy">
						<LucideCopy class="size-3.5" />
						{m["tools.runner.copy"]()}
					</span>
				</CopyToClipBoardBtn>
				{#each downloads as d (d.ext)}
					<button
						type="button"
						class={s.CARD_ACTION}
						data-testid="{id}-download{d.ext}"
						onclick={() =>
							downloadTextAsFile(downloadName(result?.filename ?? "", d.ext), result?.text ?? "")}
					>
						<LucideDownload class="size-3.5" />
						{m["tools.runner.download"]({ format: d.ext })}
					</button>
				{/each}
			</div>
		</div>
		{#if notes}
			<div class="flex flex-col gap-1.5 text-xs text-ink-muted">{@render notes(result)}</div>
		{/if}
		{#if result.cached}
			<p class="text-xs text-ink-muted" data-testid="{id}-cached">{m["tools.recent.reused"]()}</p>
		{/if}
		{#if result.text.trim()}
			<!-- A long result scrolls in place: it takes focus so the keyboard can scroll it. -->
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<pre
				class="scrollbar-custom max-h-[60dvh] min-w-0 overflow-auto rounded-lg border border-line bg-surface p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-ink"
				tabindex="0"
				data-testid="{id}-text">{shown}</pre>
			{#if cut}
				<p class={s.NOTICE} data-testid="{id}-truncated">
					{m["tools.runner.truncated"]({
						shown: formatNumber(SHOWN_CHARS),
						total: formatNumber(result.text.length),
					})}
				</p>
			{/if}
		{:else}
			<p class={s.NOTICE}>{m["tools.runner.empty_result"]()}</p>
		{/if}
	</section>
{/if}

<ToolRecent
	bind:this={recent}
	{tool}
	{id}
	initial={history}
	activeId={activeRun?.id ?? null}
	onopen={open}
	ondeleted={deleted}
/>
