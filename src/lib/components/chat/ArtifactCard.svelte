<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import type { ArtifactOperation, ArtifactKind } from "$lib/utils/artifacts";
	import { artifactOpKey } from "$lib/utils/artifacts";
	import { getArtifactsContext } from "$lib/utils/artifactsContext";

	import LucideCode from "~icons/lucide/code-xml";
	import LucideImage from "~icons/lucide/image";
	import LucideFileText from "~icons/lucide/file-text";
	import LucideAtom from "~icons/lucide/atom";
	import LucideTable from "~icons/lucide/table";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideAppWindow from "~icons/lucide/app-window";
	import LucideWorkflow from "~icons/lucide/workflow";
	import LucidePresentation from "~icons/lucide/presentation";
	import EosIconsLoading from "~icons/eos-icons/loading";

	interface Props {
		op: ArtifactOperation;
		messageId: string;
		opIndex: number;
	}

	let { op, messageId, opIndex }: Props = $props();

	const ctx = getArtifactsContext();

	let cardRef = $derived(ctx?.registry.byMessageOp.get(artifactOpKey(messageId, opIndex)));
	let artifact = $derived(cardRef ? ctx?.registry.artifacts.get(cardRef.identifier) : undefined);
	let version = $derived(
		cardRef && cardRef.version > 0 ? artifact?.versions[cardRef.version - 1] : undefined
	);

	// A file the coding agent showed that is no longer on the computer can't open.
	let fileGone = $derived(version?.presented?.state === "gone");
	let missing = $derived(!ctx || !version || fileGone);
	// The owner deleted this version (C122): the card says so and points at the current one.
	let deleted = $derived(version?.deleted === true && !!artifact);
	let streaming = $derived(!!version && !version.complete);
	// Highlight only the card whose version the panel is currently displaying
	let isActive = $derived.by(() => {
		if (!ctx || !version || !artifact) return false;
		if (!ctx.panel.open || ctx.panel.identifier !== version.identifier) return false;
		const displayed = Math.min(
			ctx.panel.version ?? artifact.versions.length,
			artifact.versions.length
		);
		return displayed === version.version;
	});

	// A later version than the first, and this card is the newest one: a subtle
	// hint, since on a phone a new version no longer opens the panel by itself.
	let isNewVersion = $derived(
		!!version &&
			!!artifact &&
			!streaming &&
			!isActive &&
			version.version > 1 &&
			version.version === artifact.versions.length
	);

	// A document or a table can be edited by hand, so its card never leads to a stale copy: it opens
	// the latest version, and says so when a newer one exists (the user's own edit, or the assistant's).
	let editableKind = $derived(version?.type === "markdown" || version?.type === "table");
	let hasNewer = $derived(
		editableKind &&
			!!version &&
			!!artifact &&
			!streaming &&
			!missing &&
			version.version < artifact.versions.length
	);

	const KIND_LABELS: Record<ArtifactKind, () => string> = {
		html: m["chat.artifact.kind.html"],
		react: m["chat.artifact.kind.react"],
		svg: m["chat.artifact.kind.svg"],
		markdown: m["chat.artifact.kind.markdown"],
		mermaid: m["chat.artifact.kind.mermaid"],
		slides: m["chat.artifact.kind.slides"],
		table: m["chat.artifact.kind.table"],
		code: m["chat.artifact.kind.code"],
	};

	let title = $derived(version?.title ?? op.title ?? op.identifier);

	let subtitle = $derived.by(() => {
		if (deleted) return m["chat.artifact.card.deleted"]();
		if (fileGone) return m["code.present.gone"]();
		if (missing) return m["chat.artifact.card.unmatched"]();
		if (!version) return "";
		if (streaming)
			return version.op === "update"
				? m["chat.artifact.card.applying"]()
				: m["chat.artifact.card.generating"]();
		const kindLabel =
			version.type === "code" && version.language
				? m["chat.artifact.card.code_lang"]({ language: version.language })
				: KIND_LABELS[version.type]();
		if (version.presented) {
			const state = version.presented.state;
			return state === "changed"
				? m["code.present.kind_changed"]({ kind: kindLabel })
				: state === "error"
					? m["code.present.kind_unreadable"]({ kind: kindLabel })
					: kindLabel;
		}
		const versionLabel = (artifact?.versions.length ?? 0) > 1 ? ` · v${version.version}` : "";
		if (version.interrupted) {
			return version.op === "update"
				? m["chat.artifact.card.edit_interrupted"]({ version: versionLabel })
				: m["chat.artifact.card.interrupted"]({ kind: kindLabel, version: versionLabel });
		}
		if (version.op === "update") {
			return version.failedPairs
				? m["chat.artifact.card.edited_failed"]({
						count: version.failedPairs,
						version: versionLabel,
					})
				: m["chat.artifact.card.edited"]({ version: versionLabel });
		}
		return m["chat.artifact.card.kind_version"]({ kind: kindLabel, version: versionLabel });
	});

	function openInPanel() {
		if (!ctx || !version || !artifact) return;
		// Follow the latest version when this card points at it, so streaming
		// updates keep flowing into the panel; otherwise pin the version.
		const isLatest = version.version === artifact.versions.length;
		ctx.panel.openArtifact(version.identifier, isLatest || editableKind ? null : version.version);
		// Edited cards land on the code diff, scrolled to the change, so the
		// edit itself is what the click reveals (only where the card is the version shown)
		if (version.op === "update" && (isLatest || !editableKind)) {
			ctx.panel.selectTab("code");
			ctx.panel.diffView = true;
		}
	}
</script>

{#if deleted}
	<div
		data-exclude-from-copy
		data-testid="artifact-card-deleted"
		class="my-2 flex w-full max-w-md items-center gap-3 rounded-lg border border-line bg-surface py-3 pr-4 pl-3.5 opacity-80 shadow-sm dark:bg-raised"
	>
		<div
			class="flex size-11 flex-none items-center justify-center rounded-xl bg-sunken text-ink-muted"
		>
			<LucideTriangleAlert class="size-5 text-amber-500" />
		</div>
		<div class="min-w-0 flex-1">
			<p class="truncate text-smd font-medium text-ink">{title}</p>
			<p class="truncate text-xs text-ink-faint">{subtitle}</p>
		</div>
		<button
			type="button"
			class="flex-none text-xs text-blue-600 underline dark:text-blue-400"
			onclick={(e) => {
				e.stopPropagation();
				if (version) ctx?.panel.openArtifact(version.identifier, null);
			}}
		>
			{m["chat.artifact.card.open_current"]()}
		</button>
	</div>
{:else}
	<button
		type="button"
		data-exclude-from-copy
		class="my-3 flex w-full max-w-md items-center gap-4 rounded-card border bg-surface py-3.5 pr-6 pl-3.5 text-left shadow-sm transition-shadow hover:shadow-md has-[+.prose]:mb-4! [.prose+&]:mt-4!
		{isActive
			? 'border-blue-300 ring-1 ring-blue-300 dark:border-blue-500/30 dark:ring-blue-500/30'
			: 'border-line hover:border-line-strong'}
		{missing ? 'cursor-default opacity-80' : 'cursor-pointer'} dark:bg-raised"
		onclick={(e) => {
			e.stopPropagation();
			openInPanel();
		}}
		disabled={missing}
		aria-label={m["chat.artifact.card.open"]({ title })}
	>
		<div
			class="flex size-11 flex-none items-center justify-center rounded-xl bg-sunken text-ink-muted"
		>
			{#if streaming}
				<EosIconsLoading class="size-5" />
			{:else if missing}
				<LucideTriangleAlert class="size-5 text-amber-500" />
			{:else if version?.type === "html"}
				<LucideAppWindow class="size-5" />
			{:else if version?.type === "react"}
				<LucideAtom class="size-5" />
			{:else if version?.type === "svg"}
				<LucideImage class="size-5" />
			{:else if version?.type === "markdown"}
				<LucideFileText class="size-5" />
			{:else if version?.type === "mermaid"}
				<LucideWorkflow class="size-5" />
			{:else if version?.type === "slides"}
				<LucidePresentation class="size-5" />
			{:else if version?.type === "table"}
				<LucideTable class="size-5" />
			{:else}
				<LucideCode class="size-5" />
			{/if}
		</div>
		<div class="min-w-0 flex-1">
			<p class="truncate text-smd font-medium text-ink">
				{title}
			</p>
			<p class="truncate text-xs text-ink-faint">
				{subtitle}
			</p>
		</div>
		{#if hasNewer}
			<span
				data-testid="artifact-card-newer"
				class="flex-none rounded-full bg-hover px-2 py-0.5 text-xxs font-medium text-ink-muted"
				>{m["chat.artifact.card.newer"]()}</span
			>
		{:else if isNewVersion}
			<span
				data-testid="artifact-card-updated"
				class="flex-none rounded-full bg-hover px-2 py-0.5 text-xxs font-medium text-ink-muted"
				>{m["chat.artifact.card.updated"]()}</span
			>
		{/if}
	</button>
{/if}
