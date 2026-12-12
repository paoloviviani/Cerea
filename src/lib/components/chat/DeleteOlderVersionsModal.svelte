<!--
	Confirm "Delete older versions" (C122): says how many versions go, that it cannot be
	undone, and that the current version and any version with an active share link stay.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import Modal from "$lib/components/Modal.svelte";

	interface Props {
		/** How many older versions the panel can see; shown as the number that go. */
		count: number;
		busy?: boolean;
		onclose?: () => void;
		onconfirm?: () => void;
	}

	let { count, busy = false, onclose, onconfirm }: Props = $props();
</script>

<Modal {onclose} width="w-[90dvh] md:w-[480px]">
	<div class="flex w-full flex-col gap-5 p-6" data-testid="delete-older-modal">
		<h2 class="text-xl font-semibold text-ink">
			{m["chat.panel.delete_older_title"]()}
		</h2>
		<p class="text-sm text-ink-muted">
			{m["chat.panel.delete_older_body"]({ count })}
		</p>
		<div class="flex items-center justify-end gap-2">
			<button
				type="button"
				class="inline-flex items-center rounded-xl border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink shadow-sm outline-hidden hover:bg-hover"
				onclick={onclose}
			>
				{m["app.cancel"]()}
			</button>
			<button
				type="button"
				disabled={busy}
				data-testid="delete-older-confirm"
				class="inline-flex items-center rounded-xl border border-danger/30 bg-danger px-3 py-1.5 text-sm font-semibold text-white hover:bg-danger disabled:opacity-50"
				onclick={onconfirm}
			>
				{m["chat.panel.delete_older_confirm"]()}
			</button>
		</div>
	</div>
</Modal>
