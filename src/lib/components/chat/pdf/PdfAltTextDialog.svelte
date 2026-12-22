<script lang="ts">
	import { untrack } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import type { AltTextValue } from "#lib/utils/pdfEditor.ts";
	import Modal from "../../Modal.svelte";

	interface Props {
		initial: AltTextValue;
		onclose: (value: AltTextValue | null) => void;
	}

	let { initial, onclose }: Props = $props();
	let altText = $state(untrack(() => initial.altText));
	let decorative = $state(untrack(() => initial.decorative));
</script>

<Modal
	width="max-w-md"
	labelledBy="pdf-alt-heading"
	closeOnBackdrop={false}
	onclose={() => onclose(null)}
>
	<form
		class="flex w-[90dvw] max-w-md flex-col gap-3 p-5 text-sm"
		data-testid="pdf-alt-dialog"
		onsubmit={(event) => {
			event.preventDefault();
			onclose({ altText: decorative ? "" : altText.trim(), decorative });
		}}
	>
		<h2 id="pdf-alt-heading" class="font-semibold text-ink">{m["chat.pdf.edit.alt_title"]()}</h2>
		<textarea
			bind:value={altText}
			disabled={decorative}
			rows="3"
			class="w-full rounded-lg border border-line bg-surface p-2 text-ink focus:ring-2 focus:ring-line-strong focus:outline-hidden disabled:opacity-40"
			aria-label={m["chat.pdf.edit.alt_label"]()}
		></textarea>
		<label class="flex items-center gap-2 text-ink">
			<input type="checkbox" bind:checked={decorative} />
			{m["chat.pdf.edit.alt_decorative"]()}
		</label>
		<div class="flex justify-end gap-2">
			<button
				type="button"
				class="btn rounded-lg border border-line px-3 py-1.5"
				onclick={() => onclose(null)}
			>
				{m["chat.pdf.edit.cancel"]()}
			</button>
			<button
				type="submit"
				class="btn rounded-lg bg-accent-solid px-3 py-1.5 font-medium text-white"
			>
				{m["chat.pdf.edit.alt_save"]()}
			</button>
		</div>
	</form>
</Modal>
