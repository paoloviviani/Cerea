<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { artifactEditKey } from "$lib/utils/artifacts";
	import { getArtifactsContext } from "$lib/utils/artifactsContext";
	import type { ArtifactEdit } from "$lib/types/Message";

	import CarbonDocument from "~icons/carbon/document";
	import CarbonTable from "~icons/carbon/table";
	import CarbonWarning from "~icons/carbon/warning";

	/**
	 * The user's own hand edit of a document or a table, on the user's side of the chat at the
	 * time it was made: one card per editing session. It opens the document (the latest version,
	 * editable). The edit is stored apart from the messages (`ArtifactEdit`), so this card is not a
	 * message and is never sent to the model.
	 */
	interface Props {
		/** The answer the edited version belongs to. */
		messageId: string;
		edit: ArtifactEdit;
	}

	let { messageId, edit }: Props = $props();

	const ctx = getArtifactsContext();

	let artifact = $derived(ctx?.registry.artifacts.get(edit.identifier));
	let version = $derived(
		artifact?.versions.find((v) => v.opKey === artifactEditKey(messageId, edit.id))
	);
	let deleted = $derived(version?.deleted === true);
	let title = $derived(version?.title ?? edit.identifier);
	let isActive = $derived.by(() => {
		if (!ctx || !version || !artifact) return false;
		if (!ctx.panel.open || ctx.panel.identifier !== version.identifier) return false;
		const shown = Math.min(ctx.panel.version ?? artifact.versions.length, artifact.versions.length);
		return shown === version.version;
	});

	function open() {
		if (version) ctx?.panel.openArtifact(version.identifier, null);
	}
</script>

{#if version && artifact}
	<div class="flex w-full justify-end" data-testid="artifact-edit-card-row">
		{#if deleted}
			<div
				data-exclude-from-copy
				data-testid="artifact-edit-card-deleted"
				class="my-1 flex w-full max-w-md items-center gap-3 rounded-xl border border-gray-200 bg-white py-3 pr-4 pl-3.5 opacity-80 shadow-xs dark:border-gray-700 dark:bg-gray-800/80"
			>
				<div
					class="flex size-9 flex-none items-center justify-center rounded-lg bg-gray-100 text-gray-500 dark:bg-gray-700/70 dark:text-gray-300"
				>
					<CarbonWarning class="text-base text-amber-500" />
				</div>
				<div class="min-w-0 flex-1">
					<p class="truncate text-sm font-medium text-gray-800 dark:text-gray-200">{title}</p>
					<p class="truncate text-xs text-gray-500 dark:text-gray-400">
						{m["chat.artifact.card.deleted"]()}
					</p>
				</div>
				<button
					type="button"
					class="flex-none text-xs text-blue-600 underline dark:text-blue-400"
					onclick={open}
				>
					{m["chat.artifact.card.open_current"]()}
				</button>
			</div>
		{:else}
			<button
				type="button"
				data-exclude-from-copy
				data-testid="artifact-edit-card"
				class="my-1 flex w-full max-w-md cursor-pointer items-center gap-3 rounded-xl border bg-white py-3 pr-6 pl-3.5 text-left shadow-xs
				{isActive
					? 'border-blue-300 ring-1 ring-blue-300 dark:border-blue-500/30 dark:ring-blue-500/30'
					: 'border-gray-200 hover:border-gray-300 dark:border-gray-700 dark:hover:border-gray-600'} dark:bg-gray-800/80"
				onclick={(e) => {
					e.stopPropagation();
					open();
				}}
				aria-label={m["chat.artifact.card.you_edited_open"]({ title, version: version.version })}
			>
				<div
					class="flex size-9 flex-none items-center justify-center rounded-lg bg-blue-50 text-blue-600 dark:bg-blue-950 dark:text-blue-300"
				>
					{#if version.type === "table"}
						<CarbonTable class="text-base" />
					{:else}
						<CarbonDocument class="text-base" />
					{/if}
				</div>
				<div class="min-w-0 flex-1">
					<p class="truncate text-sm font-medium text-gray-800 dark:text-gray-200">{title}</p>
					<p class="truncate text-xs text-gray-500 dark:text-gray-400">
						{m["chat.artifact.card.you_edited"]({ version: version.version })}
					</p>
				</div>
			</button>
		{/if}
	</div>
{/if}
