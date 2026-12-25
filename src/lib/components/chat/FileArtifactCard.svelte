<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import { getArtifactsContext } from "#lib/utils/artifactsContext.ts";
	import { findFileVersionBySha } from "#lib/utils/fileArtifacts.ts";
	import { fileKindLabel, formatFileSize, isInlineRasterImage } from "#lib/utils/filePreview.ts";
	import { readFileBytes, triggerBrowserDownload } from "#lib/utils/fileBytes.ts";
	import {
		cachedFileBytes,
		fileBaseName,
		fileDirName,
		runFileName,
	} from "#lib/utils/execution/fileIdentity.ts";
	import { retryFileUpload } from "#lib/utils/execution/runFiles.ts";
	import InlineRasterImage from "./InlineRasterImage.svelte";
	import MiddleTruncate from "./MiddleTruncate.svelte";

	import TypeTile from "#lib/components/artifacts/TypeTile.svelte";
	import { fileIcon, fileTag } from "#lib/utils/artifactIcons.ts";
	import LucideDownload from "~icons/lucide/download";
	import LucideRefreshCw from "~icons/lucide/refresh-cw";

	/**
	 * One produced file: the single card every file gets, live and after a
	 * reload, on the surfaces that show it (a run's file rows, a tool's files,
	 * a fence's output). The file's identity is its sha256, computed in the
	 * browser when the run listed it, so nothing here depends on whether an
	 * upload has answered; the join to the file-artifact registry (by sha256
	 * and name, never by name alone) only decides whether the file can open in
	 * the panel and which version it is.
	 *
	 * The whole card opens the file in the side panel, which offers Download.
	 * The card itself carries Download only when the panel cannot be the way to
	 * it: the file does not open there, it was not saved, or it is already in it.
	 *
	 * `variant="row"` is a row inside a surface that already frames it (the
	 * run card), separated by dividers; `"card"` is a standalone surface for a
	 * file shown outside a run.
	 *
	 * A file whose upload failed is shown as "not saved": it can still be
	 * downloaded while this tab holds its bytes (and saved again), and after a
	 * reload the card says it is gone rather than vanishing.
	 */
	interface Props {
		/** `path` is the sandbox path of a live file or the stored name. */
		file: { path: string; size: number };
		/** sha256 of these exact bytes. */
		sha256?: string;
		/** Direct-emission mode: the file's own text. */
		inlineContent?: string;
		/** The output store's URL; derived from the conversation and sha256 when absent. */
		downloadUrl?: string;
		/** Whether the stored reference says the bytes are in the store. */
		uploaded?: boolean;
		/** Rendered inside the artifact panel: the card does not open anything. */
		inPanel?: boolean;
		/** Show a raster image under the row without a click (a chat figure). */
		autoExpand?: boolean;
		variant?: "row" | "card";
		/** A generated image: the prompt it was drawn from, shown under it. */
		prompt?: string;
		/** The prompt the image model says it used instead, when it rewrote the first. */
		revisedPrompt?: string;
		/**
		 * Where the bytes come from when they are not the chat's output store
		 * or this tab's sandbox: the coding agent's file, read from the computer
		 * by path (the card the agent's `show_user` shows). Used by Download and
		 * the inline image.
		 */
		loadBytes?: () => Promise<ArrayBuffer | Uint8Array<ArrayBuffer>>;
		/** Why the file can't be used (it is no longer on the computer): the card says so and offers no action. */
		unavailable?: string;
		/**
		 * Open is the caller's to do (a file an agent showed: the first open keeps a copy in Cerea,
		 * then opens the panel; ADR 0150 item 3). The card opens even before the file is in the
		 * registry. `false` says nothing opened: the card then offers Download itself.
		 */
		onopen?: () => Promise<boolean>;
	}

	let {
		file,
		sha256,
		inlineContent,
		downloadUrl,
		uploaded,
		inPanel = false,
		autoExpand = false,
		variant = "card",
		prompt,
		revisedPrompt,
		loadBytes,
		unavailable,
		onopen,
	}: Props = $props();

	const ctx = getArtifactsContext();
	const metaId = $props.id();

	/** Full name: relative path under the working directory. */
	let fullName = $derived(runFileName(file.path));
	let baseName = $derived(fileBaseName(fullName));
	let dirName = $derived(fileDirName(fullName));

	let resolved = $derived.by(() => {
		const registry = ctx?.fileRegistry;
		if (!registry || !sha256) return undefined;
		const found = findFileVersionBySha(registry, sha256, fullName);
		if (!found) return undefined;
		const artifact = registry.artifacts.get(found.name);
		const version = artifact?.versions[found.version - 1];
		if (!artifact || !version) return undefined;
		return {
			name: found.name,
			version: found.version,
			total: artifact.versions.length,
			size: version.size,
			uploaded: version.uploaded,
			deleted: version.deleted === true,
			messageId: version.messageId,
			runKey: version.runKey,
		};
	});

	let size = $derived(inlineContent !== undefined ? file.size : (resolved?.size ?? file.size));
	let kindLabel = $derived(fileKindLabel(baseName));
	const FileIcon = $derived(fileIcon(baseName));
	let versionLabel = $derived(resolved && resolved.total > 1 ? ` · v${resolved.version}` : "");
	/** "dir/ · Kind · size · v2": short, the directory only when there is one. */
	let meta = $derived(
		[dirName ? `${dirName}/` : "", kindLabel, `${formatFileSize(size)}${versionLabel}`]
			.filter(Boolean)
			.join(" · ")
	);

	// What the reference says wins over the prop: a retried upload upgrades it.
	let storedFlag = $derived(resolved?.uploaded ?? uploaded);
	let kept = $derived(sha256 !== undefined && cachedFileBytes(sha256) !== undefined);
	let notSaved = $derived(storedFlag === false);
	let gone = $derived(
		!!unavailable || (notSaved && !kept && inlineContent === undefined && !loadBytes)
	);
	// The owner deleted this version (C122).
	let deleted = $derived(resolved?.deleted === true);

	let conversationId = $derived(page.params?.id);
	let storeUrl = $derived(
		notSaved
			? undefined
			: (downloadUrl ??
					(sha256 && conversationId
						? `${base}/conversation/${conversationId}/code-execution/output/${sha256}`
						: undefined))
	);

	let isActive = $derived.by(() => {
		if (!ctx || !resolved) return false;
		if (!ctx.panel.open || ctx.panel.identifier !== resolved.name) return false;
		const displayed = Math.min(ctx.panel.version ?? resolved.total, resolved.total);
		return displayed === resolved.version;
	});

	// The panel looks a name up among the text artifacts first: a file of the same name would show
	// that artifact instead, so its card offers Download and does not open.
	const shadowed = $derived(!!resolved && !onopen && !!ctx?.registry.artifacts.has(resolved.name));
	const canOpen = $derived(
		((!!resolved && !shadowed) || !!onopen) && !inPanel && !gone && !deleted
	);
	let openFailed = $state(false);
	const showsDownload = $derived(!gone && !deleted && (!canOpen || notSaved || openFailed));

	let opening = $state(false);
	async function openInPanel(): Promise<void> {
		if (!canOpen || opening) return;
		if (onopen) {
			opening = true;
			openFailed = false;
			try {
				openFailed = !(await onopen());
			} catch {
				openFailed = true;
			} finally {
				opening = false;
			}
			return;
		}
		if (!resolved) return;
		// Follow the latest version when this card points at it.
		ctx?.panel.openArtifact(
			resolved.name,
			resolved.version >= resolved.total ? null : resolved.version
		);
	}

	/**
	 * A click anywhere on the card opens the file. The name is a real button, for the keyboard and
	 * screen readers, and its click arrives here too. The card's other controls keep their own
	 * action, a chat's picture opens full screen (the message's own handler), and selecting text (a
	 * generated image's prompt) is not a click on the card. The click still reaches the window, where
	 * open menus close on it.
	 */
	function onCardClick(event: MouseEvent): void {
		if (!canOpen) return;
		const target = event.target instanceof Element ? event.target : null;
		const control = target?.closest("button, a");
		if (control && !control.hasAttribute("data-card-open")) return;
		if (target instanceof HTMLImageElement && !onopen) return;
		const selection = window.getSelection();
		if (
			!control &&
			selection?.isCollapsed === false &&
			event.currentTarget instanceof Node &&
			event.currentTarget.contains(selection.anchorNode)
		)
			return;
		void openInPanel();
	}

	const load = () =>
		loadBytes ? loadBytes() : readFileBytes({ file, sha256, inlineContent, downloadUrl: storeUrl });

	let downloading = $state(false);
	let downloadError = $state<string | null>(null);
	async function downloadFile(): Promise<void> {
		downloading = true;
		downloadError = null;
		try {
			triggerBrowserDownload(baseName, await load());
		} catch (err) {
			downloadError = err instanceof Error ? err.message : m["chat.file_card.gone_error"]();
		} finally {
			downloading = false;
		}
	}

	let retrying = $state(false);
	let retryFailed = $state(false);
	let canRetry = $derived(
		notSaved && kept && !!resolved && !!conversationId && !!sha256 && !inPanel
	);
	async function retry(): Promise<void> {
		if (!resolved || !conversationId || !sha256) return;
		retrying = true;
		retryFailed = false;
		try {
			const ok = await retryFileUpload({
				conversationId,
				messageId: resolved.messageId,
				runKey: resolved.runKey ?? `chat:retry-${sha256.slice(0, 12)}`,
				file: { name: resolved.name, size, sha256 },
			});
			retryFailed = !ok;
		} finally {
			retrying = false;
		}
	}

	const showsImage = $derived(autoExpand && isInlineRasterImage(baseName) && !gone && !deleted);

	const ACTION =
		"flex items-center justify-center gap-1 rounded-md px-1.5 py-1.5 @[520px]:px-2 text-xs text-accent hover:bg-accent-subtle disabled:cursor-not-allowed disabled:opacity-60";
</script>

{#snippet nameAndMeta()}
	<MiddleTruncate
		text={baseName}
		class="text-sm font-medium text-ink {canOpen && variant === 'row'
			? 'group-hover/card:underline'
			: ''}"
	/>
	<span id={metaId} class="block truncate text-xs text-ink-faint">
		{meta}
	</span>
{/snippet}

<!-- The keyboard's way in is the button inside; this only makes the rest of the card a target. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<li
	class="group/card @container list-none {variant === 'row'
		? 'py-3 first:pt-1 last:pb-1 [&:not(:first-child)]:border-t [&:not(:first-child)]:border-gray-300/50 dark:[&:not(:first-child)]:border-gray-600/40'
		: `my-1 w-full max-w-md min-w-[min(26rem,calc(100cqw-3rem))] rounded-lg border bg-surface px-3.5 py-3 dark:bg-raised ${isActive ? 'border-accent ring-1 ring-blue-300 ' : canOpen ? 'border-line transition-colors hover:border-line-strong' : 'border-line'}`} {canOpen
		? 'cursor-pointer'
		: ''}"
	data-exclude-from-copy
	data-testid="file-artifact-card"
	onclick={onCardClick}
>
	<div class="flex items-center gap-2.5 @[520px]:gap-3">
		<div class="flex-none @max-[380px]:hidden">
			<TypeTile icon={FileIcon} tag={fileTag(baseName)} />
		</div>
		{#if canOpen}
			<button
				type="button"
				class="min-w-[8ch] flex-1 cursor-pointer text-left"
				data-card-open
				aria-busy={opening}
				aria-describedby={metaId}
				aria-label={m["chat.file_card.open_label"]({ name: baseName })}
			>
				{@render nameAndMeta()}
			</button>
		{:else}
			<div class="min-w-[8ch] flex-1">
				{@render nameAndMeta()}
			</div>
		{/if}
		<div class="flex flex-none items-center gap-0.5">
			{#if deleted && !inPanel}
				<button
					type="button"
					class={ACTION}
					data-testid="file-card-open-current"
					onclick={() => ctx?.panel.openArtifact(resolved?.name ?? "", null)}
				>
					{m["chat.artifact.card.open_current"]()}
				</button>
			{/if}
			{#if showsDownload}
				<button
					type="button"
					class={ACTION}
					aria-label={m["chat.file_card.download_label"]({ name: baseName })}
					title={m["chat.file_card.download_label"]({ name: baseName })}
					disabled={downloading}
					onclick={downloadFile}
				>
					<LucideDownload class="size-4 @[520px]:size-3.5" />
					<span class="hidden @[520px]:inline">{m["chat.file_card.download"]()}</span>
				</button>
			{/if}
		</div>
	</div>
	{#if deleted}
		<p class="mt-1.5 text-xs text-warn" data-testid="file-deleted">
			{m["chat.artifact.card.deleted"]()}
		</p>
	{:else if unavailable}
		<p class="mt-1.5 text-xs text-warn" data-testid="file-unavailable">
			{unavailable}
		</p>
	{:else if notSaved}
		<p
			class="mt-1.5 flex flex-wrap items-center gap-x-2 text-xs text-warn"
			data-testid="file-not-saved"
		>
			{#if gone}
				<span>{m["chat.file_card.not_saved_gone"]()}</span>
			{:else}
				<span>{m["chat.file_card.not_saved"]()}</span>
				{#if canRetry}
					<button
						type="button"
						class="inline-flex items-center gap-1 underline"
						disabled={retrying}
						onclick={retry}
					>
						<LucideRefreshCw class="size-3" />
						{retrying ? m["chat.file_card.saving"]() : m["chat.file_card.retry"]()}
					</button>
				{/if}
				{#if retryFailed}<span>{m["chat.file_card.retry_failed"]()}</span>{/if}
			{/if}
		</p>
	{/if}
	{#if showsImage}
		<div class="pt-3">
			<InlineRasterImage name={baseName} {load} />
		</div>
	{/if}
	{#if prompt}
		<div class="space-y-0.5 pt-2 text-xs text-ink-faint" data-testid="image-prompt">
			<p>{m["chat.file_card.image_prompt"]({ prompt })}</p>
			{#if revisedPrompt && revisedPrompt !== prompt}
				<p data-testid="image-revised-prompt">
					{m["chat.file_card.image_revised"]({ prompt: revisedPrompt })}
				</p>
			{/if}
		</div>
	{/if}
	{#if downloadError}
		<p class="pt-1 text-xs text-warn">{downloadError}</p>
	{/if}
</li>
