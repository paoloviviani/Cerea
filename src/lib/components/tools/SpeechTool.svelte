<!-- Tools → Speech: text in, an audio file out. -->
<script lang="ts">
	import { onDestroy, onMount } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import { base } from "#lib/utils/base.ts";
	import type { Problem } from "#lib/api/v3/problem.ts";
	import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
	import { formatNumber } from "#lib/i18n/format.ts";
	import * as s from "#lib/components/overlay/styles.ts";

	interface Props {
		status: {
			available: boolean;
			reachable: boolean;
			models: string[];
			default: string | null;
			maxCharacters: number;
		};
	}
	interface Voice {
		id: string;
		label: string;
	}

	let { status }: Props = $props();
	let text = $state("");
	let model = $state("");
	let voices = $state<Voice[]>([]);
	/** Empty means the provider's default voice. */
	let voice = $state("");
	let speed = $state("1");
	let format = $state<"mp3" | "wav">("mp3");
	let busy = $state(false);
	let voicesLoading = $state(false);
	let error = $state<string | null>(null);
	let voicesError = $state<string | null>(null);
	let audioUrl = $state("");
	let filename = $state("");
	let audioType = $state("");
	/** What the audio on screen was made with; the fields may have changed since. */
	let made = $state({ model: "", voice: "", speed: 1 });
	const speedNumber = $derived(Number(speed));
	const speedValid = $derived(
		Number.isFinite(speedNumber) && speedNumber >= 0.25 && speedNumber <= 4
	);

	function clearAudio() {
		if (audioUrl) URL.revokeObjectURL(audioUrl);
		audioUrl = "";
		filename = "";
		audioType = "";
	}

	// Only the reply for the model selected last counts.
	let voicesRequest = 0;

	async function loadVoices() {
		const request = ++voicesRequest;
		// The previous model's voices must not be offered or sent for this one.
		voices = [];
		voice = "";
		voicesError = null;
		voicesLoading = !!model;
		if (!model) return;
		try {
			const body = await apiV3<{ voices: Voice[]; defaultVoice: string | null }>(
				`/tools/voices?${new URLSearchParams({ model })}`
			);
			if (request !== voicesRequest) return;
			voices = body.voices;
			if (voices.length) {
				const preferred = voices.find((entry) => entry.id === body.defaultVoice);
				voice = (preferred ?? voices[0]).id;
			}
		} catch {
			// The detail is in the server's log: the user gets what they can do instead.
			if (request !== voicesRequest) return;
			voicesError = m["tools.speech.voices_failed"]();
		} finally {
			if (request === voicesRequest) voicesLoading = false;
		}
	}

	onMount(() => {
		if (!model) model = status.default ?? status.models[0] ?? "";
		void loadVoices();
	});
	/** The request in flight, cancelled by the button or by leaving the page. */
	let controller: AbortController | undefined;
	onDestroy(() => {
		controller?.abort();
		clearAudio();
	});

	function filenameFrom(header: string | null): string {
		const match = /filename="?([^";]+)"?/i.exec(header ?? "");
		return match?.[1] ?? `speech.${format}`;
	}

	async function run(event: SubmitEvent) {
		event.preventDefault();
		if (busy || !text.trim() || !speedValid || !model) return;
		const request = { model, voice: voice.trim(), speed: speedNumber };
		busy = true;
		error = null;
		clearAudio();
		controller = new AbortController();
		const { signal } = controller;
		try {
			const response = await fetch(`${base}/api/v3/tools/speech`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					input: text,
					model: request.model,
					voice: request.voice || undefined,
					speed: request.speed,
					format,
				}),
				signal,
			});
			if (!response.ok) {
				const problem = (await response.json().catch(() => null)) as Partial<Problem> | null;
				const refused = new ApiV3Error(response.status, problem, "");
				if (!signal.aborted) error = refused.code ? refused.message : m["tools.speech.failed"]();
				return;
			}
			const blob = await response.blob();
			// Cancelled or left while the audio was arriving: nothing would ever revoke its URL.
			if (signal.aborted) return;
			audioType = response.headers.get("content-type") || blob.type;
			filename = filenameFrom(response.headers.get("content-disposition"));
			made = request;
			audioUrl = URL.createObjectURL(blob);
		} catch {
			// The browser's own wording ("Failed to fetch") is not for users.
			if (!signal.aborted) error = m["tools.speech.unreachable"]();
		} finally {
			busy = false;
		}
	}
</script>

<div class="flex min-w-0 flex-col gap-4" data-testid="speech-tool">
	<p class="text-sm text-ink-muted">{m["tools.speech.intro"]()}</p>

	{#if !status.available}
		<div class={s.EMPTY} data-testid="speech-unavailable">
			<p class={s.EMPTY_TITLE}>{m["tools.speech.unavailable_title"]()}</p>
			<p class="max-w-md text-center text-xs text-ink-muted">
				{status.reachable ? m["tools.speech.unavailable"]() : m["tools.speech.unreachable"]()}
			</p>
		</div>
	{:else}
		<p class="text-xs text-ink-muted">
			{m["tools.speech.limit"]({ count: formatNumber(status.maxCharacters) })}
		</p>
		<form class="flex flex-col gap-4" onsubmit={run} data-testid="speech-form">
			<div>
				<label class={s.LABEL} for="speech-text">{m["tools.speech.text"]()}</label>
				<textarea
					id="speech-text"
					class={s.INPUT}
					rows="6"
					maxlength={status.maxCharacters}
					placeholder={m["tools.speech.text_placeholder"]()}
					bind:value={text}
					disabled={busy}
				></textarea>
			</div>

			<div class="grid gap-4 sm:grid-cols-2">
				{#if status.models.length > 1}
					<div>
						<label class={s.LABEL} for="speech-model">{m["tools.speech.model"]()}</label>
						<select
							id="speech-model"
							class={s.INPUT}
							bind:value={model}
							onchange={() => void loadVoices()}
							disabled={busy}
						>
							{#each status.models as name (name)}
								<option value={name}>{name}</option>
							{/each}
						</select>
					</div>
				{/if}
				<div>
					<label class={s.LABEL} for="speech-voice">{m["tools.speech.voice"]()}</label>
					{#if voices.length}
						<select id="speech-voice" class={s.INPUT} bind:value={voice} disabled={busy}>
							{#each voices as entry (entry.id)}
								<option value={entry.id}>{entry.label}</option>
							{/each}
						</select>
					{:else}
						<input
							id="speech-voice"
							class={s.INPUT}
							maxlength="200"
							bind:value={voice}
							disabled={busy}
						/>
					{/if}
					{#if voicesLoading}
						<p class={s.HINT}>{m["tools.speech.voices_loading"]()}</p>
					{:else if voicesError}
						<p class={s.HINT}>{voicesError}</p>
					{:else if !voices.length}
						<p class={s.HINT}>{m["tools.speech.voice_hint"]()}</p>
					{/if}
				</div>
				<div>
					<label class={s.LABEL} for="speech-speed">{m["tools.speech.speed"]()}</label>
					<input
						id="speech-speed"
						class={s.INPUT}
						type="number"
						min="0.25"
						max="4"
						step="0.05"
						bind:value={speed}
						disabled={busy}
					/>
					<p class={s.HINT}>{m["tools.speech.speed_hint"]()}</p>
				</div>
				<div>
					<label class={s.LABEL} for="speech-format">{m["tools.speech.format"]()}</label>
					<select id="speech-format" class={s.INPUT} bind:value={format} disabled={busy}>
						<option value="mp3">{m["tools.speech.format_mp3"]()}</option>
						<option value="wav">{m["tools.speech.format_wav"]()}</option>
					</select>
				</div>
			</div>

			{#if !speedValid}
				<p class={s.ERROR} role="alert">{m["tools.speech.speed_invalid"]()}</p>
			{/if}
			<div class="flex flex-wrap items-center gap-2">
				<button
					type="submit"
					class={s.PRIMARY}
					disabled={busy || !text.trim() || !speedValid || !model}
					data-testid="speech-submit"
				>
					{busy ? m["tools.speech.working"]() : m["tools.speech.submit"]()}
				</button>
				{#if busy}
					<button
						type="button"
						class={s.SECONDARY}
						onclick={() => controller?.abort()}
						data-testid="speech-cancel"
					>
						{m["app.cancel"]()}
					</button>
				{/if}
			</div>
		</form>

		{#if error}
			<p class={s.ERROR} role="alert" data-testid="speech-error">{error}</p>
		{/if}

		{#if audioUrl}
			<section class="flex min-w-0 flex-col gap-3" data-testid="speech-result" aria-live="polite">
				<h2 class="text-sm font-medium">{m["tools.speech.result"]()}</h2>
				<audio controls src={audioUrl} aria-label={m["tools.speech.audio_label"]()}></audio>
				<div>
					<a
						class={s.SECONDARY}
						href={audioUrl}
						download={filename}
						type={audioType}
						data-testid="speech-download"
					>
						{m["tools.speech.download"]()}
					</a>
				</div>
				<p class="text-xs text-ink-muted">
					{made.voice
						? m["tools.speech.meta"](made)
						: m["tools.speech.meta_default_voice"]({ model: made.model, speed: made.speed })}
				</p>
			</section>
		{/if}
	{/if}
</div>
