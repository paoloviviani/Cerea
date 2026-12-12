<!--
	A drop area for a batch of files, plus a click-to-browse fallback.

	Two things it deliberately does *not* do.

	**It does not upload.** It collects a list and hands it back, because the
	caller decides where the files go — a new knowledge base that does not exist
	yet, or an existing one. A component that uploaded as soon as a file landed
	would be unusable in the create dialog, where there is nothing to upload to
	until the base is made.

	**It does not filter by extension.** The server decides from the bytes
	(`files/knowledgeUpload.ts`) and answers 415 with what is accepted; `accept`
	only narrows the picker, and a refusal is shown by the caller as the
	server's own message.
	What it does enforce is the *size* limit, because that one is known up front
	and a rejection after a long upload is the worse place to learn it.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import LucideFilePlus from "~icons/lucide/file-plus";
	import LucideX from "~icons/lucide/x";
	import { formatNumber } from "$lib/i18n/format";

	interface Props {
		files: File[];
		maxBytes?: number;
		disabled?: boolean;
		hint?: string;
		/** The `accept` attribute of the picker. */
		accept?: string;
	}

	let {
		files = $bindable([]),
		maxBytes,
		disabled = false,
		hint,
		accept: acceptAttr,
	}: Props = $props();

	let hovering = $state(false);
	let refused = $state<string[]>([]);
	let input: HTMLInputElement | null = null;

	function humanise(bytes: number): string {
		if (bytes >= 1024 * 1024) {
			return m["app.size.mb"]({ value: formatNumber(Math.round(bytes / (1024 * 1024))) });
		}
		if (bytes >= 1024) return m["app.size.kb"]({ value: formatNumber(Math.round(bytes / 1024)) });
		return m["app.size.b"]({ value: formatNumber(bytes) });
	}

	function take(incoming: FileList | null) {
		if (!incoming || disabled) return;
		const tooBig: string[] = [];
		const kept: File[] = [];
		for (const file of Array.from(incoming)) {
			if (maxBytes && file.size > maxBytes) {
				tooBig.push(`${file.name} (${humanise(file.size)})`);
				continue;
			}
			// Deduplicated by name *and* size: dropping the same batch twice is
			// an easy accident, and two identical uploads are two documents to
			// pay to index.
			if (files.some((existing) => existing.name === file.name && existing.size === file.size)) {
				continue;
			}
			kept.push(file);
		}
		files = [...files, ...kept];
		refused = tooBig;
	}

	function drop(event: DragEvent) {
		event.preventDefault();
		hovering = false;
		take(event.dataTransfer?.files ?? null);
	}

	function remove(index: number) {
		files = files.filter((_, i) => i !== index);
	}
</script>

<div class="flex flex-col gap-2">
	<!-- A button rather than a div with a click handler: this is the
	     keyboard-reachable way to open the picker, and a drop area that only
	     works with a mouse is a drop area half the people cannot use. -->
	<button
		type="button"
		{disabled}
		onclick={() => input?.click()}
		ondragover={(event) => {
			event.preventDefault();
			hovering = true;
		}}
		ondragleave={() => (hovering = false)}
		ondrop={drop}
		class="flex flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed p-6 text-sm transition-colors disabled:opacity-50 {hovering
			? 'border-accent bg-accent-subtle'
			: 'border-line hover:bg-hover'}"
	>
		<LucideFilePlus class="text-ink-faint" />
		<span>{m["app.file_drop.prompt"]()}</span>
		<span class="text-xs text-ink-faint">
			{hint ?? m["app.file_drop.accept_hint"]()}
			{#if maxBytes}· {m["app.file_drop.max_each"]({ size: humanise(maxBytes) })}{/if}
		</span>
	</button>

	<input
		bind:this={input}
		type="file"
		multiple
		accept={acceptAttr}
		class="hidden"
		onchange={(event) => {
			take((event.currentTarget as HTMLInputElement).files);
			// Cleared so choosing the same file again still fires a change.
			(event.currentTarget as HTMLInputElement).value = "";
		}}
	/>

	{#if refused.length > 0}
		<p class="text-xs text-danger">
			{m["app.file_drop.too_big"]({ files: refused.join(", ") })}
		</p>
	{/if}

	{#if files.length > 0}
		<ul class="flex flex-col gap-1">
			{#each files as file, index (file.name + file.size)}
				<li
					class="flex items-center justify-between gap-2 rounded border border-line px-2 py-1 text-xs"
				>
					<span class="truncate">{file.name}</span>
					<span class="flex shrink-0 items-center gap-2">
						<span class="text-ink-faint">{humanise(file.size)}</span>
						<button
							type="button"
							onclick={() => remove(index)}
							aria-label={m["app.file_drop.remove"]({ name: file.name })}
							class="text-ink-faint hover:text-ink"
						>
							<LucideX />
						</button>
					</span>
				</li>
			{/each}
		</ul>
	{/if}
</div>
