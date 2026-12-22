<script lang="ts">
	import { untrack } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import Modal from "../../Modal.svelte";

	interface Props {
		initial: string;
		onclose: (text: string | null) => void;
	}

	let { initial, onclose }: Props = $props();
	let text = $state(untrack(() => initial));

	function focusIt(node: HTMLTextAreaElement) {
		// The modal takes the focus as it mounts; the field takes it back.
		setTimeout(() => node.focus(), 0);
	}
</script>

<Modal
	width="max-w-md"
	labelledBy="pdf-comment-heading"
	closeOnBackdrop={false}
	onclose={() => onclose(null)}
>
	<form
		class="flex w-[90dvw] max-w-md flex-col gap-3 p-5"
		data-testid="pdf-comment-dialog"
		onsubmit={(event) => {
			event.preventDefault();
			onclose(text);
		}}
	>
		<h2 id="pdf-comment-heading" class="text-sm font-semibold text-ink">
			{m["chat.pdf.edit.comment_title"]()}
		</h2>
		<textarea
			{@attach focusIt}
			bind:value={text}
			rows="5"
			class="w-full rounded-lg border border-line bg-surface p-2 text-sm text-ink focus:ring-2 focus:ring-line-strong focus:outline-hidden"
			aria-label={m["chat.pdf.edit.comment_label"]()}
		></textarea>
		<div class="flex justify-end gap-2 text-sm">
			<button
				type="button"
				class="btn rounded-lg border border-line px-3 py-1.5"
				onclick={() => onclose(null)}
			>
				{m["chat.pdf.edit.cancel"]()}
			</button>
			<button
				type="submit"
				class="btn rounded-lg bg-accent-solid px-3 py-1.5 font-medium text-white hover:bg-accent-solid-hover disabled:opacity-40"
				disabled={!text.trim() && !initial}
			>
				{m["chat.pdf.edit.comment_save"]()}
			</button>
		</div>
	</form>
</Modal>
