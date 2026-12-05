<!--
	Tools → Document extraction: upload a document, get its text (Markdown where the reader gives
	it) to copy or download as .md or .txt.

	Calls `POST /api/v2/tools/extract`, the chat's extraction path as the user (reader resolution,
	privacy routing and metering as for an upload). A page range applies to PDFs; a reader that
	cannot select pages reads the whole document and the result says so. Behind an explanation when
	no reader is set up; a reader picker appears when the user may use more than one.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { formatNumber } from "$lib/i18n/format";
	import * as s from "$lib/components/overlay/styles";
	import ToolRunner, { type RunnerResult } from "./ToolRunner.svelte";

	interface Props {
		status: {
			available: boolean;
			readers: { id: string; local: boolean }[];
			default: string | null;
			pdfOnly: boolean;
			maxBytes: number;
		};
	}

	interface Extracted {
		text: string;
		filename: string;
		pages: number;
		mime: string;
		reader?: string;
		wholeRead: boolean;
		pagesIgnored: boolean;
		readerFallback: boolean;
	}

	let { status }: Props = $props();

	const ACCEPT_ALL =
		".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.epub,application/pdf,image/png,image/jpeg,image/webp";
	const accept = $derived(status.pdfOnly ? ".pdf,application/pdf" : ACCEPT_ALL);

	let pages = $state("");
	let reader = $state("");
	const limitMb = $derived(formatNumber(Math.floor(status.maxBytes / 1024 / 1024)));
</script>

<div class="flex min-w-0 flex-col gap-4" data-testid="extraction-tool">
	<p class="text-sm text-ink-muted">{m["tools.extraction.intro"]()}</p>

	{#if !status.available}
		<div class={s.EMPTY} data-testid="extraction-unavailable">
			<p class={s.EMPTY_TITLE}>{m["tools.extraction.unavailable_title"]()}</p>
			<p class="max-w-md text-center text-xs text-ink-muted">
				{m["tools.extraction.unavailable"]()}
			</p>
		</div>
	{:else}
		<p class="text-xs text-ink-muted">
			{status.pdfOnly
				? m["tools.extraction.limits_pdf"]({ mb: limitMb })
				: m["tools.extraction.limits"]({ mb: limitMb })}
		</p>
		<ToolRunner
			id="extraction"
			endpoint="extract"
			{accept}
			maxBytes={status.maxBytes}
			submitLabel={m["tools.extraction.submit"]()}
			resultLabel={m["tools.extraction.result_label"]()}
			downloads={[
				{ ext: ".md", type: "text/markdown" },
				{ ext: ".txt", type: "text/plain" },
			]}
			values={() => ({ pages, reader })}
		>
			{#snippet fields({ file, busy })}
				<div class="grid gap-4 sm:grid-cols-2">
					{#if !file || file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf")}
						<div>
							<label class={s.LABEL} for="extraction-pages">{m["tools.extraction.pages"]()}</label>
							<input
								id="extraction-pages"
								class={s.INPUT}
								bind:value={pages}
								disabled={busy}
								inputmode="numeric"
								autocomplete="off"
								placeholder={m["tools.extraction.pages_placeholder"]()}
							/>
							<p class={s.HINT}>{m["tools.extraction.pages_hint"]()}</p>
						</div>
					{/if}
					{#if status.readers.length > 1}
						<div>
							<label class={s.LABEL} for="extraction-reader">{m["tools.extraction.reader"]()}</label
							>
							<select id="extraction-reader" class={s.INPUT} bind:value={reader} disabled={busy}>
								<option value="">
									{m["tools.extraction.reader_default"]({ reader: status.default ?? "" })}
								</option>
								{#each status.readers as r (r.id)}
									<option value={r.id}>{r.id}</option>
								{/each}
							</select>
						</div>
					{/if}
				</div>
			{/snippet}
			{#snippet notes(answer: RunnerResult)}
				{@const result = answer as Extracted}
				<p class="flex flex-wrap gap-x-4 gap-y-1">
					<span>{m["tools.extraction.meta_pages"]({ count: formatNumber(result.pages) })}</span>
					{#if result.reader}<span
							>{m["tools.extraction.meta_reader"]({ reader: result.reader })}</span
						>{/if}
				</p>
				{#if result.pagesIgnored}
					<p data-testid="extraction-pages-ignored">{m["tools.extraction.pages_ignored"]()}</p>
				{:else if result.wholeRead}
					<p data-testid="extraction-whole-read">{m["tools.extraction.whole_read"]()}</p>
				{/if}
				{#if result.readerFallback}<p>{m["tools.extraction.reader_fallback"]()}</p>{/if}
			{/snippet}
		</ToolRunner>
		<p class={s.NOTICE} data-testid="extraction-stored">{m["tools.extraction.stored"]()}</p>
	{/if}
</div>
