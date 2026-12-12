<script lang="ts">
	import { SECONDARY } from "$lib/components/overlay/styles";
	import { m } from "$lib/paraglide/messages";
	import Modal from "$lib/components/Modal.svelte";
	import { onMount } from "svelte";

	interface Props {
		open?: boolean;
		title?: string;
		onclose?: () => void;
		onsave?: (payload: { title: string }) => void;
	}

	let { open = false, title = "", onclose, onsave }: Props = $props();

	let newTitle = $state("");
	let inputEl: HTMLInputElement | undefined = $state();

	$effect.pre(() => {
		// keep local input in sync if parent changes title while open
		if (open) {
			newTitle = title;
		}
	});

	function close() {
		open = false;
		onclose?.();
	}

	function save() {
		const trimmed = (newTitle ?? "").trim();
		if (!trimmed) return;
		onsave?.({ title: trimmed });
		close();
	}

	onMount(() => {
		// small delay to ensure modal mounted then focus/select
		setTimeout(() => {
			inputEl?.focus();
			inputEl?.select();
		}, 0);
	});
</script>

{#if open}
	<Modal onclose={close} width="w-[90dvh] md:w-[480px]">
		<form
			class="flex w-full flex-col gap-5 p-6"
			onsubmit={(e) => {
				e.preventDefault();
				save();
			}}
		>
			<div class="flex items-start justify-between">
				<h2 class="text-md font-semibold text-ink">
					{m["app.rename_chat.title"]()}
				</h2>
				<button type="button" class="group" onclick={close} aria-label={m["app.close"]()}>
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

			<div class="flex flex-col gap-2">
				<label for="conv-title" class="text-sm text-ink-muted">{m["app.rename_chat.field"]()}</label
				>
				<input
					autocomplete="off"
					id="conv-title"
					bind:this={inputEl}
					value={newTitle}
					oninput={(e) => (newTitle = (e.currentTarget as HTMLInputElement).value)}
					class="w-full rounded-lg border border-line bg-surface px-3 py-2 text-[15px] text-ink outline-hidden placeholder:text-ink-faint focus:ring-2 focus:ring-line-strong"
					placeholder={m["app.rename_chat.placeholder"]()}
				/>
			</div>

			<div class="flex items-center justify-end gap-2">
				<button type="button" class={SECONDARY} onclick={close}>
					{m["app.cancel"]()}
				</button>
				<button
					type="submit"
					class="inline-flex min-h-9 items-center rounded-lg bg-accent-solid px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-11"
					disabled={!newTitle?.trim()}
				>
					{m["app.save"]()}
				</button>
			</div>
		</form>
	</Modal>
{/if}
