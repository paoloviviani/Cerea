<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import ArtifactCard from "$lib/components/chat/ArtifactCard.svelte";
	import FileArtifactCard from "$lib/components/chat/FileArtifactCard.svelte";
	import type { PresentedFilesStore } from "$lib/utils/presentedFiles.svelte";
	import {
		artifactKindOfPresented,
		presentedName,
		type PresentedFile,
	} from "$lib/utils/presentedFile";
	import { isInlineRasterImage } from "$lib/utils/filePreview";
	import { presentedIdentifier } from "$lib/utils/presentedArtifacts";

	/**
	 * A file the agent showed the user (`show_user`), as the card the chat uses
	 * for the same kind of thing: a page, document, table or drawing is the
	 * chat's `ArtifactCard` (it opens the chat's `ArtifactPanel` beside the
	 * transcript); any other file is the chat's `FileArtifactCard`, read from the
	 * computer on Download and, for a raster image, shown under the card.
	 */
	interface Props {
		presented: PresentedFile;
		store: PresentedFilesStore;
	}

	let { presented, store }: Props = $props();

	let artifactKind = $derived(artifactKindOfPresented(presented.kind));
	let live = $derived(store.live[presented.path]);
	let gone = $derived(live?.state === "gone");
	let name = $derived(presentedName(presented));
</script>

<div class="my-1" data-testid="agent-presented" data-kind={presented.kind}>
	{#if artifactKind}
		<ArtifactCard
			op={{
				kind: "create",
				identifier: presentedIdentifier(presented.path),
				type: artifactKind,
				title: name,
				content: "",
				closed: true,
			}}
			messageId={`presented:${presented.callId}`}
			opIndex={0}
		/>
	{:else}
		<ul class="space-y-2">
			<FileArtifactCard
				file={{ path: presented.path, size: presented.size }}
				autoExpand={presented.kind === "image" && isInlineRasterImage(presented.path)}
				loadBytes={() => store.bytes(presented.path)}
				unavailable={gone ? m["code.present.unavailable"]() : undefined}
			/>
		</ul>
	{/if}
	{#if presented.note}
		<p class="-mt-1 mb-1 max-w-md px-1 text-xs text-ink-muted" data-testid="agent-presented-note">
			{presented.note}
		</p>
	{/if}
</div>
