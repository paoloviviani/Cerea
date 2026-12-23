<script lang="ts">
	import { changeChat, refusalMessage } from "#lib/utils/chatApi.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { UrlDependency } from "#lib/types/UrlDependency.ts";
	import { safeInvalidate } from "#lib/utils/safeInvalidate.ts";
	import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
	import { page } from "$app/state";
	import type { Model } from "#lib/types/Model.ts";
	import { error } from "#lib/stores/errors.ts";
	import { modelLabel } from "#lib/utils/customModelEntries.ts";

	interface Props {
		models: Model[];
		currentModel: Model;
	}

	let { models, currentModel }: Props = $props();

	const convsStore = useConversationsStore();

	let selectedModelId = $derived(
		models.some((m) => m.id === currentModel.id)
			? currentModel.id
			: (models[0]?.id ?? currentModel.id)
	);

	async function handleModelChange() {
		if (!page.params.id) return;

		try {
			await changeChat(page.params.id, { model: selectedModelId });

			await Promise.all([safeInvalidate(UrlDependency.Conversation), convsStore.refresh()]);
		} catch (err) {
			console.error(err);
			error.set(refusalMessage(err, m["chat.model_switch.failed"]()));
		}
	}
</script>

<div
	class="mx-auto mt-0 flex w-fit flex-col items-center justify-center gap-2 rounded-lg border border-line bg-gray-500/20 p-4"
>
	<span> {m["chat.model_switch.unavailable"]()} </span>
	<div class="flex items-center space-x-2">
		<select bind:value={selectedModelId} class="rounded-md bg-sunken px-2 py-1 max-sm:max-w-32">
			{#each models as model (model.id)}
				<option value={model.id}>{modelLabel(model)}</option>
			{/each}
		</select>
		<button
			onclick={handleModelChange}
			disabled={selectedModelId === currentModel.id}
			class="rounded-md bg-sunken px-2 py-1"
		>
			{m["chat.model_switch.use"]()}
		</button>
	</div>
</div>
