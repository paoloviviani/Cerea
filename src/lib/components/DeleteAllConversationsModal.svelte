<script lang="ts">
	import { DANGER_SOLID, SECONDARY } from "$lib/components/overlay/styles";
	import { m } from "$lib/paraglide/messages";
	import Modal from "$lib/components/Modal.svelte";
	import { onMount } from "svelte";

	interface Props {
		open?: boolean;
		onclose?: () => void;
		ondelete?: () => void;
	}

	let { open = false, onclose, ondelete }: Props = $props();

	let deleteButtonEl: HTMLButtonElement | undefined = $state();

	function close() {
		open = false;
		onclose?.();
	}

	function confirmDelete() {
		ondelete?.();
		close();
	}

	onMount(() => {
		setTimeout(() => {
			deleteButtonEl?.focus();
		}, 100);
	});
</script>

{#if open}
	<Modal onclose={close} width="w-[90dvh] md:w-[480px]">
		<div class="flex w-full flex-col gap-5 p-6">
			<div class="flex items-start justify-between">
				<h2 class="text-md font-semibold text-ink">
					{m["delete_all_conversations.title"]()}
				</h2>
				<button
					type="button"
					class="group outline-hidden"
					onclick={close}
					aria-label={m["delete_all_conversations.close"]()}
				>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						viewBox="0 0 32 32"
						class="size-5 text-ink-muted group-hover:text-ink-faint"
						><path
							d="M24 9.41 22.59 8 16 14.59 9.41 8 8 9.41 14.59 16 8 22.59 9.41 24 16 17.41 22.59 24 24 22.59 17.41 16 24 9.41z"
							fill="currentColor"
						/></svg
					>
				</button>
			</div>

			<p class="text-sm text-ink-muted">
				{m["delete_all_conversations.body"]()}
			</p>

			<div class="flex items-center justify-end gap-2">
				<button type="button" class={SECONDARY} onclick={close}>
					{m["delete_all_conversations.cancel"]()}
				</button>
				<button
					bind:this={deleteButtonEl}
					type="button"
					class={DANGER_SOLID}
					onclick={confirmDelete}
				>
					{m["delete_all_conversations.confirm"]()}
				</button>
			</div>
		</div>
	</Modal>
{/if}
