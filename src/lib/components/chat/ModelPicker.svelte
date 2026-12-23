<script lang="ts">
	import { changeChat, refusalMessage } from "#lib/utils/chatApi.ts";
	import { m } from "#lib/paraglide/messages.js";
	/**
	 * Switch the model this conversation runs on.
	 *
	 * Deliberately **not** the Models dialog. That one is a management surface:
	 * it sets the deployment default, edits per-model settings, and opens a
	 * detail view. Reaching it from the composer meant the control that looks
	 * most like a picker — it even draws a caret — was the one thing that could
	 * not pick, and the only way to move a conversation to another model was to
	 * change the default for every future chat as a side effect.
	 *
	 * So this lists, and does one thing when you choose.
	 *
	 * **What "choose" means depends on whether a conversation exists yet**, and
	 * that is not a special case bolted on — it is what the two screens already
	 * mean. In a conversation the model is pinned on the conversation document,
	 * so this PATCHes it. On a new chat there is nothing to pin: the composer
	 * reads `settings.activeModel`, so choosing sets what this chat will start
	 * on. The app already states that rule to the reader — "the default is what a
	 * new chat starts on; an open chat keeps its own" — and this follows it
	 * rather than inventing a third behaviour.
	 *
	 * The PATCH is the one `ModelSwitch.svelte` already makes for the
	 * "this model is no longer available" banner, including the invalidation
	 * afterwards: the conversation document *and* the sidebar both carry the
	 * model, so refreshing one and not the other leaves the list showing the
	 * model the chat has just stopped using.
	 *
	 * The list, search and layout are `ModelPickerDialog` (shared with /code's
	 * "More models"); this file is only the business logic behind a pick.
	 */
	import { page } from "$app/state";
	import ModelPickerDialog from "#lib/components/ModelPickerDialog.svelte";
	import { error } from "#lib/stores/errors.ts";
	import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
	import { useSettingsStore } from "#lib/stores/settings.ts";
	import type { Model } from "#lib/types/Model.ts";
	import { UrlDependency } from "#lib/types/UrlDependency.ts";
	import { safeInvalidate } from "#lib/utils/safeInvalidate.ts";
	import type { PickerModel } from "#lib/utils/modelEffortPicker.ts";

	interface Props {
		models: Model[];
		currentModel: Model;
		onclose: () => void;
	}

	let { models, currentModel, onclose }: Props = $props();

	const settings = useSettingsStore();
	const convsStore = useConversationsStore();

	let busy = $state<string | null>(null);

	/** No conversation yet means the new-chat screen. See the module comment. */
	const conversationId = $derived(page.params?.id);

	const pickerModels = $derived<PickerModel[]>(
		models.map((model) => ({
			id: model.id,
			name: model.displayName || model.name,
			description: model.description,
			logoUrl: model.logoUrl,
			baseName: model.customBase?.displayName,
			byok: model.byok,
		}))
	);

	async function choose(id: string) {
		busy = id;
		try {
			if (!conversationId) {
				// Nothing to pin yet. This is the same write the Models dialog's
				// "Set as default" makes, and it is correct here: on this screen
				// the default *is* what the chat about to be created starts on.
				settings.instantSet({ activeModel: id });
				onclose();
				return;
			}

			await changeChat(conversationId, { model: id });
			// Both, for the reason in the module comment: the conversation and
			// the sidebar each hold the model.
			await Promise.all([safeInvalidate(UrlDependency.Conversation), convsStore.refresh()]);
			onclose();
		} catch (err) {
			console.error(err);
			error.set(refusalMessage(err, m["chat.model_picker.failed"]()));
			busy = null;
		}
	}
</script>

<ModelPickerDialog
	models={pickerModels}
	currentId={currentModel.id}
	title={m["chat.model_picker.title"]()}
	subtitle={conversationId
		? m["chat.model_picker.subtitle_chat"]()
		: m["chat.model_picker.subtitle_new"]()}
	{busy}
	onchoose={choose}
	{onclose}
/>
