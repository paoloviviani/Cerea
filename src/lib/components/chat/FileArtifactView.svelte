<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { formatNumber } from "#lib/i18n/format.ts";
	import { onDestroy } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { page } from "$app/state";
	import SlideImages from "./SlideImages.svelte";
	import PdfViewer from "./PdfViewer.svelte";
	import OfficeEditorIsland from "./OfficeEditorIsland.svelte";
	import { chooseOfficeViewer } from "#lib/utils/officeViewer.ts";
	import {
		fetchPreviewPdfBytes,
		officePreviewEnabledIn,
		previewUrlFor,
		slidesPayloadFor,
	} from "#lib/utils/officePreview.ts";
	import LucideFileText from "~icons/lucide/file-text";
	import LucideDownload from "~icons/lucide/download";
	import { renderDocxPreview } from "#lib/utils/docxPreview.ts";
	import type { FileArtifactVersion } from "#lib/utils/fileArtifacts.ts";
	import { readFileBytes, triggerBrowserDownload } from "#lib/utils/fileBytes.ts";
	import { cachedFileBytes, fileBaseName } from "#lib/utils/execution/fileIdentity.ts";
	import {
		FILE_PREVIEW_MAX_BYTES,
		FILE_PREVIEW_TEXT_CHARS,
		FILE_PREVIEW_TEXT_MAX_BYTES,
		fileExtensionOf,
		filePreviewMimeType,
		formatFileSize,
		previewPlan,
		type FilePreviewKind,
	} from "#lib/utils/filePreview.ts";
	import { buildDocxSrcdoc, PREVIEW_ALLOW, PREVIEW_SANDBOX } from "#lib/utils/previewSrcdoc.ts";
	import { escapeHTML } from "#lib/utils/markedLight.ts";

	/**
	 * One version of a file artifact in the artifact panel. The bytes come from
	 * this tab's own copy while it holds them, else from the server-side output
	 * store (GridFS, addressed by conversation + sha256, never duplicated).
	 * What renders is `previewPlan`'s answer, the same on every device: PDFs in
	 * the page by pdf.js, decks by pptx-glimpse (or the server's PDF when it
	 * has one), Word files by docx-preview + DOMPurify in a sandboxed frame, a
	 * download card for everything else.
	 */
	interface Props {
		version: FileArtifactVersion;
		conversationId: string | undefined;
		/**
		 * The owner's own chat, on the file's newest version: the Office editor opens it for
		 * editing. An older version opens read-only.
		 */
		editable?: boolean;
		/** The owner's own chat, whichever version is shown (never a shared link or a read-only view). */
		ownFile?: boolean;
		/**
		 * Where the bytes are when they are not the conversation's output store: a file an agent
		 * showed and Cerea kept (ADR 0150 item 3). The server's converter and the Office editor
		 * are keyed by a conversation, so such a file is drawn in the browser, from these bytes.
		 */
		fileUrl?: string;
		/** The hash of a newer version that arrived while the one shown is being edited. */
		newer?: string;
	}

	let {
		version,
		conversationId,
		editable = false,
		ownFile = false,
		fileUrl,
		newer,
	}: Props = $props();

	// Set (to the version's hash) when the Office editor could not load or open that version:
	// the preview takes over, with a line saying so.
	let editorFailed = $state<string | null>(null);

	const stored = $derived(version.uploaded !== false);
	const downloadUrl = $derived(
		fileUrl && stored
			? fileUrl
			: conversationId && stored
				? `${base}/conversation/${conversationId}/code-execution/output/${version.sha256}`
				: undefined
	);
	// This tab's own bytes make a file available even before (or without) the store.
	const available = $derived(
		downloadUrl !== undefined || cachedFileBytes(version.sha256) !== undefined
	);
	const converter = $derived(fileUrl ? false : officePreviewEnabledIn(page.data));
	const plan = $derived(
		previewPlan(version.name, { converter, stored: downloadUrl !== undefined })
	);
	const kind = $derived(plan.kind);
	// Which viewer this file gets: one decision, in `chooseOfficeViewer`.
	const viewer = $derived(
		chooseOfficeViewer({
			name: version.name,
			editorEnabled: page.data?.euroOfficeEnabled === true,
			ownFile: ownFile && !!conversationId && !fileUrl,
			stored: downloadUrl !== undefined,
			editorFailed: editorFailed === version.sha256,
			// `?viewer=preview` shows the preview on purpose, to compare the two.
			forced: page.url.searchParams.get("viewer"),
		})
	);
	const useEditor = $derived(viewer === "editor");
	const baseName = $derived(fileBaseName(version.name));

	type Payload =
		| { kind: "text"; text: string; truncated: boolean }
		| { kind: "image"; url: string }
		| { kind: "pdf"; bytes: Uint8Array }
		| { kind: "docx"; html: string }
		| {
				kind: "slides";
				slides: { number: number; src: string }[];
				note: string | null;
				details: string[];
		  };

	let status = $state<"idle" | "loading" | "ready" | "error">("idle");
	let payload = $state<Payload | null>(null);
	let error = $state<string | null>(null);
	// Plain, not $state: the template shows `payload.url`, and the effect
	// below reads this through revokeObjectUrl(). As state it became the
	// effect's dependency, so setting it after a fetch restarted the effect:
	// every image re-downloaded forever and never left "Loading preview…".
	let objectUrl: string | null = null;

	function revokeObjectUrl() {
		if (objectUrl) {
			URL.revokeObjectURL(objectUrl);
			objectUrl = null;
		}
	}

	onDestroy(revokeObjectUrl);

	const TOO_BIG = m["chat.file_view.too_big_document"]();

	// The values the fetch depends on, not the objects: the registry is rebuilt as messages
	// change, and a PDF being edited must not be read again because of it.
	const fileName = $derived(version.name);
	const fileSize = $derived(version.size);
	const fileSha = $derived(version.sha256);
	const planned = $derived(plan.kind);
	const planFallback = $derived(plan.fallback);
	// A PDF of the conversation itself, newest version, in the owner's own chat (ADR 0168).
	const pdfEdit = $derived(
		editable &&
			ownFile &&
			conversationId &&
			!fileUrl &&
			stored &&
			kind === "pdf" &&
			fileExtensionOf(version.name) === "pdf"
			? { conversationId, version }
			: undefined
	);

	// Refetch whenever the version (or its conversation) changes; a slow
	// earlier fetch that resolves after a version switch is dropped.
	$effect(() => {
		const url = downloadUrl;
		const name = fileName;
		const size = fileSize;
		const sha = fileSha;
		const selected = planned;
		const fallback = planFallback;
		const ext = fileExtensionOf(name);
		const here = available;
		if (useEditor) {
			// The editor reads the file itself; no preview to make.
			status = "idle";
			payload = null;
			error = null;
			revokeObjectUrl();
			return;
		}
		if (!here || selected === "none") {
			status = "idle";
			payload = null;
			error = null;
			revokeObjectUrl();
			return;
		}
		if (
			size > FILE_PREVIEW_MAX_BYTES &&
			(selected === "pdf" || selected === "docx" || selected === "pptx" || selected === "office")
		) {
			status = "error";
			payload = null;
			error = TOO_BIG;
			revokeObjectUrl();
			return;
		}
		if (selected === "text" && size > FILE_PREVIEW_TEXT_MAX_BYTES) {
			status = "error";
			payload = null;
			error = m["chat.file_view.too_big_file"]();
			revokeObjectUrl();
			return;
		}
		let cancelled = false;
		status = "loading";
		payload = null;
		error = null;
		revokeObjectUrl();

		const bytesOf = async () => {
			const data = await readFileBytes({
				file: { path: name, size },
				sha256: sha,
				downloadUrl: url,
			});
			return data instanceof Uint8Array ? data : new Uint8Array(data);
		};

		async function render(kindToRender: FilePreviewKind): Promise<Payload> {
			if (kindToRender === "office") {
				// The server's PDF of this file (made on the first view and
				// kept), drawn by pdf.js like any PDF.
				return {
					kind: "pdf",
					bytes: await fetchPreviewPdfBytes(previewUrlFor(conversationId ?? "", sha)),
				};
			}
			const bytes = await bytesOf();
			if (kindToRender === "pptx") {
				if (bytes.byteLength > FILE_PREVIEW_MAX_BYTES) throw new Error(TOO_BIG);
				const shown = await slidesPayloadFor(name, bytes);
				return {
					kind: "slides",
					slides: shown.slides ?? [],
					note: shown.note ?? null,
					details: shown.details ?? [],
				};
			}
			if (kindToRender === "text") {
				// The recorded size is metadata, not the bytes themselves.
				if (bytes.byteLength > FILE_PREVIEW_TEXT_MAX_BYTES) {
					throw new Error(m["chat.file_view.too_big_file"]());
				}
				const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
				return text.length > FILE_PREVIEW_TEXT_CHARS
					? { kind: "text", text: text.slice(0, FILE_PREVIEW_TEXT_CHARS), truncated: true }
					: { kind: "text", text, truncated: false };
			}
			if (kindToRender === "image") {
				objectUrl = URL.createObjectURL(
					new Blob([bytes as Uint8Array<ArrayBuffer>], { type: filePreviewMimeType(ext) })
				);
				return { kind: "image", url: objectUrl };
			}
			if (kindToRender === "pdf") {
				if (bytes.byteLength > FILE_PREVIEW_MAX_BYTES) throw new Error(TOO_BIG);
				return { kind: "pdf", bytes };
			}
			if (bytes.byteLength > FILE_PREVIEW_MAX_BYTES) throw new Error(TOO_BIG);
			const html = await renderDocxPreview(bytes, { fontBase: `${base}/fonts/office` });
			return { kind: "docx", html };
		}

		void (async () => {
			try {
				let shown: Payload;
				try {
					shown = await render(selected);
				} catch (err) {
					// The server's conversion failed or is not there: draw it from the bytes.
					if (!fallback || cancelled) throw err;
					shown = await render(fallback);
				}
				if (cancelled) {
					revokeObjectUrl();
					return;
				}
				payload = shown;
				status = "ready";
			} catch (err) {
				if (cancelled) return;
				status = "error";
				payload = null;
				error = err instanceof Error ? err.message : m["chat.file_view.unavailable"]();
			}
		})();
		return () => {
			cancelled = true;
		};
	});

	async function downloadNone(): Promise<void> {
		try {
			triggerBrowserDownload(
				baseName,
				await readFileBytes({
					file: { path: version.name, size: version.size },
					sha256: version.sha256,
					downloadUrl,
				})
			);
		} catch {
			// The card stays as it is.
		}
	}

	const docxChannel = `file_${Math.random().toString(36).slice(2)}`;
	let docxSrcdoc = $derived(
		payload?.kind === "docx" ? buildDocxSrcdoc(payload.html, docxChannel) : ""
	);
</script>

<div class="flex h-full flex-col" data-testid="file-artifact-view" data-kind={kind}>
	{#if editorFailed === version.sha256 && !useEditor}
		<p
			class="flex-none border-b border-line bg-sunken px-3 py-1.5 text-xs text-ink-muted"
			role="status"
			data-testid="office-editor-unavailable"
		>
			{m["chat.file_view.editor_unavailable"]()}
		</p>
	{/if}
	{#if useEditor && conversationId}
		<OfficeEditorIsland
			{conversationId}
			name={version.name}
			sha256={version.sha256}
			messageId={version.messageId}
			{editable}
			onfail={() => (editorFailed = version.sha256)}
		/>
	{:else if !available}
		<div class="flex flex-1 items-center justify-center px-6 py-8">
			<p class="max-w-sm text-center text-sm text-ink-faint">
				{stored ? m["chat.file_view.gone"]() : m["chat.file_view.gone_unsaved"]()}
			</p>
		</div>
	{:else if kind === "none"}
		<div class="flex flex-1 items-center justify-center px-6 py-8">
			<div
				class="flex w-full max-w-sm items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3"
			>
				<LucideFileText class="size-8 flex-none text-ink-faint" />
				<div class="min-w-0 flex-1">
					<p class="truncate font-mono text-sm text-ink" title={version.name}>
						{version.name}
					</p>
					<p class="text-xs text-ink-faint">{formatFileSize(version.size)}</p>
				</div>
				<button
					type="button"
					onclick={downloadNone}
					class="flex flex-none items-center gap-1 rounded-md px-2 py-1 text-xs text-accent hover:bg-accent-solid-hover"
					aria-label={m["chat.file_view.download_label"]({ name: baseName })}
				>
					<LucideDownload class="size-3.5" />
					{m["chat.file_view.download"]()}
				</button>
			</div>
		</div>
	{:else if status === "loading" || status === "idle"}
		<div class="flex flex-1 items-center justify-center px-6 py-8">
			<p class="text-sm text-ink-faint">{m["chat.file_view.loading"]()}</p>
		</div>
	{:else if status === "error"}
		<div class="flex flex-1 items-center justify-center px-6 py-8">
			<p class="max-w-sm text-center text-sm text-warn">{error}</p>
		</div>
	{:else if payload?.kind === "text"}
		<div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto px-6 py-5">
			<!-- eslint-disable svelte/no-at-html-tags -->
			<pre
				class="overflow-auto rounded-lg border border-line bg-sunken p-3 font-mono text-xs break-words whitespace-pre-wrap text-ink">{@html escapeHTML(
					payload.text
				)}</pre>
			{#if payload.truncated}
				<p class="mt-2 text-xs text-ink-faint">
					{m["chat.file_view.truncated"]({
						chars: formatNumber(FILE_PREVIEW_TEXT_CHARS / 1000, { maximumFractionDigits: 0 }),
						size: formatFileSize(version.size),
					})}
				</p>
			{/if}
		</div>
	{:else if payload?.kind === "image"}
		<div
			class="scrollbar-custom flex min-h-0 flex-1 items-start justify-center overflow-auto px-6 py-5"
		>
			<img
				src={payload.url}
				alt={m["chat.file_view.preview_alt"]({ name: version.name })}
				class="max-h-full rounded-lg border border-line"
			/>
		</div>
	{:else if payload?.kind === "pdf"}
		<div class="relative min-h-0 flex-1">
			<PdfViewer
				title={baseName}
				bytes={payload.bytes}
				showDownload={!(conversationId && version.name.toLowerCase().endsWith(".pdf"))}
				edit={pdfEdit}
				{newer}
			/>
		</div>
	{:else if payload?.kind === "slides"}
		<div class="min-h-0 flex-1">
			<SlideImages
				title={version.name}
				slides={payload.slides}
				note={payload.note}
				details={payload.details}
			/>
		</div>
	{:else if payload?.kind === "docx"}
		<div class="min-h-0 flex-1">
			<iframe
				title={m["chat.file_view.preview_alt"]({ name: version.name })}
				class="h-full w-full bg-surface"
				sandbox={PREVIEW_SANDBOX}
				allow={PREVIEW_ALLOW}
				allowfullscreen
				referrerpolicy="no-referrer"
				srcdoc={docxSrcdoc}
			></iframe>
		</div>
	{/if}
</div>
