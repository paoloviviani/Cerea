<!-- Tools → Speech: text in, a Kokoro-compatible audio file out. -->
<script lang="ts">
	import { onDestroy, onMount } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import { base } from "#lib/utils/base.ts";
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
	let voice = $state("af_heart");
	let speed = $state("1");
	let format = $state<"mp3" | "wav">("mp3");
	let busy = $state(false);
	let voicesLoading = $state(false);
	let error = $state<string | null>(null);
	let voicesError = $state<string | null>(null);
	let audioUrl = $state("");
	let filename = $state("");
	let audioType = $state("");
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

	async function loadVoices() {
		voicesLoading = true;
		voicesError = null;
		if (!model) {
			voices = [];
			voicesLoading = false;
			return;
		}
		try {
			const response = await fetch(
				`${base}/api/v2/tools/speech?model=${encodeURIComponent(model)}`
			);
			const body = (await response.json().catch(() => null)) as {
				voices?: Voice[];
				error?: string;
			} | null;
			if (!response.ok) throw new Error(body?.error ?? m["tools.speech.voices_failed"]());
			voices = body?.voices ?? [];
			if (voices.length && !voices.some((entry) => entry.id === voice)) voice = voices[0].id;
		} catch (err) {
			voices = [];
			voicesError = err instanceof Error ? err.message : m["tools.speech.voices_failed"]();
		} finally {
			voicesLoading = false;
		}
	}

	onMount(() => {
		if (!model) model = status.default ?? status.models[0] ?? "";
		void loadVoices();
	});
	onDestroy(clearAudio);

	function filenameFrom(header: string | null): string {
		const match = /filename="?([^";]+)"?/i.exec(header ?? "");
		return match?.[1] ?? `speech.${format}`;
	}

	async function run(event: SubmitEvent) {
		event.preventDefault();
		if (busy || !text.trim() || !voice.trim() || !speedValid || !model) return;
		busy = true;
		error = null;
		clearAudio();
		try {
			const response = await fetch(`${base}/api/v2/tools/speech`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					input: text,
					model,
					voice: voice.trim(),
					speed: speedNumber,
					response_format: format,
				}),
			});
			if (!response.ok) {
				const body = (await response.json().catch(() => null)) as { error?: string } | null;
				throw new Error(body?.error ?? m["tools.speech.failed"]());
			}
			const blob = await response.blob();
			audioType = response.headers.get("content-type") || blob.type;
			filename = filenameFrom(response.headers.get("content-disposition"));
			audioUrl = URL.createObjectURL(blob);
		} catch (err) {
			error = err instanceof Error ? err.message : m["tools.speech.failed"]();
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
			{m["tools.speech.limit"]({ count: status.maxCharacters })}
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
						<input id="speech-voice" class={s.INPUT} bind:value={voice} disabled={busy} />
					{/if}
					{#if voicesLoading}
						<p class={s.HINT}>{m["tools.speech.voices_loading"]()}</p>
					{:else if voicesError}
						<p class={s.HINT}>{voicesError}</p>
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
			<div>
				<button
					type="submit"
					class={s.PRIMARY}
					disabled={busy || !text.trim() || !voice.trim() || !speedValid || !model}
					data-testid="speech-submit"
				>
					{busy ? m["tools.speech.working"]() : m["tools.speech.submit"]()}
				</button>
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
					{m["tools.speech.meta"]({ model, voice, speed: speedNumber })}
				</p>
			</section>
		{/if}
	{/if}
</div>
