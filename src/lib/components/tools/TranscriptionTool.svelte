<!--
	Tools → Transcription: upload a recording, get its transcript to copy or download as .txt.

	Each run is kept as an entry of the user's history ("Recent", `ToolRecent.svelte`) until they
	delete it, like a chat's attachments; an entry can be opened and run again without uploading.
	Calls `POST /api/v3/tools/transcripts`, which is the chat's `transcribe` helper as the user:
	billed, routed and access-checked like any call. Hidden behind an explanation when no model is
	set up; a model picker appears when the user may use more than one. The gateway returns text,
	not timed segments, so only .txt is offered (no .srt/.vtt).
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { formatNumber } from "#lib/i18n/format.ts";
	import { getLocale } from "#lib/paraglide/runtime.js";
	import * as s from "#lib/components/overlay/styles.ts";
	import type { ToolRunOptions, ToolRunView } from "#lib/types/ToolRun.ts";
	import ToolRunner, { type RunnerResult } from "./ToolRunner.svelte";

	interface Props {
		status: {
			available: boolean;
			reachable: boolean;
			models: string[];
			default: string | null;
			maxBytes: number;
		};
		history: { runs: ToolRunView[]; nextCursor: string | null };
	}

	interface Transcript {
		text: string;
		filename: string;
		model: string;
		cached: boolean;
		language?: string;
		durationSeconds?: number;
	}

	let { status, history }: Props = $props();

	// The audio the picker offers: the types the helper takes, as MIME classes plus the extensions
	// a phone sometimes leaves untyped.
	const ACCEPT =
		"audio/*,video/mp4,video/quicktime,video/webm,video/x-matroska,video/3gpp,.mp3,.m4a,.wav,.ogg,.opus,.flac,.webm,.mp4,.mov,.m4v,.3gp,.mkv";
	/** Common languages by code; the picker names them in the user's own language. */
	const LANGUAGES = [
		"en",
		"it",
		"fr",
		"de",
		"es",
		"pt",
		"nl",
		"pl",
		"ro",
		"sv",
		"da",
		"nb",
		"fi",
		"cs",
		"el",
		"hu",
		"tr",
		"ru",
		"uk",
		"ar",
		"he",
		"hi",
		"zh",
		"ja",
		"ko",
	];
	function languageName(code: string): string {
		try {
			return new Intl.DisplayNames([getLocale()], { type: "language" }).of(code) ?? code;
		} catch {
			return code;
		}
	}

	let language = $state("");
	let model = $state("");
	const names = $derived(
		LANGUAGES.map((code) => ({ code, label: languageName(code) })).sort((a, b) =>
			a.label.localeCompare(b.label, getLocale())
		)
	);

	function restore(options: ToolRunOptions) {
		language = options.language;
		// The default shows as the empty choice, whatever model it resolved to when it ran.
		model =
			status.models.includes(options.model) && options.model !== status.default
				? options.model
				: "";
	}

	function duration(seconds: number): string {
		const total = Math.round(seconds);
		const h = Math.floor(total / 3600);
		const min = Math.floor((total % 3600) / 60);
		const sec = total % 60;
		const two = (n: number) => String(n).padStart(2, "0");
		return h > 0 ? `${h}:${two(min)}:${two(sec)}` : `${min}:${two(sec)}`;
	}
</script>

<div class="flex min-w-0 flex-col gap-4" data-testid="transcription-tool">
	<p class="text-sm text-ink-muted">{m["tools.transcription.intro"]()}</p>

	{#if !status.available}
		<div class={s.EMPTY} data-testid="transcription-unavailable">
			<p class={s.EMPTY_TITLE}>
				{status.reachable
					? m["tools.transcription.unavailable_title"]()
					: m["tools.transcription.unreachable_title"]()}
			</p>
			<p class="max-w-md text-center text-xs text-ink-muted">
				{status.reachable
					? m["tools.transcription.unavailable"]()
					: m["tools.transcription.unreachable"]()}
			</p>
		</div>
	{:else}
		<p class="text-xs text-ink-muted">
			{m["tools.transcription.limits"]({
				mb: formatNumber(Math.floor(status.maxBytes / 1024 / 1024)),
			})}
		</p>
		<ToolRunner
			id="transcription"
			tool="transcription"
			{history}
			{restore}
			endpoint="transcripts"
			accept={ACCEPT}
			maxBytes={status.maxBytes}
			submitLabel={m["tools.transcription.submit"]()}
			resultLabel={m["tools.transcription.result_label"]()}
			downloads={[{ ext: ".txt", type: "text/plain" }]}
			values={() => ({ language, model })}
		>
			{#snippet fields({ busy })}
				<div class="grid gap-4 sm:grid-cols-2">
					<div>
						<label class={s.LABEL} for="transcription-language">
							{m["tools.transcription.language"]()}
						</label>
						<select
							id="transcription-language"
							class={s.INPUT}
							bind:value={language}
							disabled={busy}
						>
							<option value="">{m["tools.transcription.language_auto"]()}</option>
							{#each names as l (l.code)}
								<option value={l.code}>{l.label}</option>
							{/each}
						</select>
						<p class={s.HINT}>{m["tools.transcription.language_hint"]()}</p>
					</div>
					{#if status.models.length > 1}
						<div>
							<label class={s.LABEL} for="transcription-model">
								{m["tools.transcription.model"]()}
							</label>
							<select id="transcription-model" class={s.INPUT} bind:value={model} disabled={busy}>
								<option value="">
									{m["tools.transcription.model_default"]({ model: status.default ?? "" })}
								</option>
								{#each status.models as id (id)}
									<option value={id}>{id}</option>
								{/each}
							</select>
						</div>
					{/if}
				</div>
			{/snippet}
			{#snippet notes(answer: RunnerResult)}
				{@const result = answer as Transcript}
				<p class="flex flex-wrap gap-x-4 gap-y-1">
					{#if result.language}<span
							>{m["tools.transcription.meta_language"]({ language: result.language })}</span
						>{/if}
					{#if result.durationSeconds}<span
							>{m["tools.transcription.meta_duration"]({
								duration: duration(result.durationSeconds),
							})}</span
						>{/if}
					<span>{m["tools.transcription.meta_model"]({ model: result.model })}</span>
				</p>
			{/snippet}
		</ToolRunner>
	{/if}
</div>
