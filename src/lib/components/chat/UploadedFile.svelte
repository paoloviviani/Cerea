<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import Rich from "#lib/i18n/Rich.svelte";
	import { page } from "$app/state";
	import { onDestroy, untrack } from "svelte";
	import type { MessageFile } from "#lib/types/Message.ts";
	import LucideX from "~icons/lucide/x";
	import LucideFile from "~icons/lucide/file";
	import LucideDownload from "~icons/lucide/download";
	import LucideFileText from "~icons/lucide/file-text";
	import Modal from "../Modal.svelte";
	import IconMic from "~icons/lucide/mic";
	import LucideLoaderCircle from "~icons/lucide/loader-circle";
	import { base } from "#lib/utils/base.ts";
	import Skeleton from "../skeleton/Skeleton.svelte";
	import { getImageGroup } from "#lib/utils/imageGroup.svelte.ts";
	import { isThumbnailable } from "#lib/utils/thumbnailable.ts";
	import { TEXT_MIME_ALLOWLIST } from "#lib/constants/mime.ts";
	import { sidePane, type FencePreview } from "#lib/stores/sidePane.svelte.ts";
	import { sha256HexSync } from "#lib/utils/execution/fileIdentity.ts";
	import { dataUrlBytes } from "#lib/utils/pdfRender.ts";
	import { isOfficeDocument } from "#lib/utils/officeFormats.ts";
	import {
		officePreviewEnabledIn,
		pdfPayloadFor,
		pdfPayloadFromSource,
		previewUrlFor,
		slidesPayloadFor,
	} from "#lib/utils/officePreview.ts";
	import {
		fetchPdfAttachmentStatus,
		getPdfAttachmentHost,
		type PdfAttachmentPreview,
	} from "#lib/utils/pdfAttachment.ts";

	interface Props {
		file: MessageFile;
		canClose?: boolean;
		onclose?: () => void;
		/**
		 * Where a `hash` file's bytes are served, as `<fileBaseUrl>/<sha>`, or what gives the
		 * URL of one by its sha.
		 * Defaults to the page's own `…/output`, which is chat's
		 * `conversation/[id]/output/[sha256]`; a surface with no conversation
		 * in its path (the `/code` panel) passes its store's route instead.
		 */
		fileBaseUrl?: string | ((sha: string) => string);
		/** The viewer owns the conversation: a withheld file then offers its explicit download. */
		canDownloadWithheld?: boolean;
	}

	let {
		file,
		canClose = true,
		onclose,
		fileBaseUrl,
		canDownloadWithheld = false,
	}: Props = $props();

	let showModal = $state(false);

	// The owner's explicit download of a privacy-withheld file: a click mints a
	// one-time token (a same-origin POST with a header only this page sends), and
	// the browser then follows the single-use link. Only in a chat, where the
	// route exists; never for a shared or read-only view.
	let withheldBusy = $state(false);
	let withheldError = $state(false);
	async function downloadWithheld(event: Event) {
		event.stopPropagation();
		if (file.type !== "hash" || withheldBusy) return;
		withheldBusy = true;
		withheldError = false;
		try {
			const res = await fetch(outputBase.replace(/\/output$/, "") + "/withheld-download", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json", "X-Cerea-Withheld-Download": "click" },
				body: JSON.stringify({ sha256: file.value }),
			});
			if (!res.ok) throw new Error(String(res.status));
			const { url } = (await res.json()) as { url: string };
			window.location.assign(url);
		} catch {
			withheldError = true;
		} finally {
			withheldBusy = false;
		}
	}

	// Capture URL once at component creation to prevent reactive updates during navigation
	// svelte-ignore state_referenced_locally
	let outputBase = (
		typeof fileBaseUrl === "string" ? fileBaseUrl : page.url.pathname.replace(/\/$/, "") + "/output"
	).replace(/\/$/, "");
	// svelte-ignore state_referenced_locally
	const urlOf =
		typeof fileBaseUrl === "function" ? fileBaseUrl : (sha: string) => `${outputBase}/${sha}`;

	function truncateMiddle(text: string, maxLength: number): string {
		if (text.length <= maxLength) {
			return text;
		}

		const halfLength = Math.floor((maxLength - 1) / 2);
		const start = text.substring(0, halfLength);
		const end = text.substring(text.length - halfLength);

		return `${start}…${end}`;
	}

	const isImage = (mime: string) =>
		mime.startsWith("image/") || mime === "webp" || mime === "jpeg" || mime === "png";

	const isAudio = (mime: string) =>
		mime.startsWith("audio/") || mime === "mp3" || mime === "wav" || mime === "x-wav";
	const isVideo = (mime: string) =>
		mime.startsWith("video/") || mime === "mp4" || mime === "x-mpeg";

	function matchesAllowed(contentType: string, allowed: readonly string[]): boolean {
		const ct = contentType.split(";")[0]?.trim().toLowerCase();
		if (!ct) return false;
		const [ctType, ctSubtype] = ct.split("/");
		for (const a of allowed) {
			const [aType, aSubtype] = a.toLowerCase().split("/");
			const typeOk = aType === "*" || aType === ctType;
			const subOk = aSubtype === "*" || aSubtype === ctSubtype;
			if (typeOk && subOk) return true;
		}
		return false;
	}

	const isPlainText = (mime: string) =>
		mime === "application/vnd.chatui.clipboard" || matchesAllowed(mime, TEXT_MIME_ALLOWLIST);

	// An Office attachment of this conversation previews in the side pane: as the
	// server's PDF when the deployment has a converter, and for a PowerPoint deck
	// drawn in the browser when it has not. Only files in a conversation's own
	// store (not another surface's `fileBaseUrl`) have the preview route.
	const officeMode = $derived.by(() => {
		if (file.type !== "hash" || fileBaseUrl !== undefined || !isOfficeDocument(file.name)) {
			return null;
		}
		if (officePreviewEnabledIn(page.data)) return "pdf" as const;
		return file.name.toLowerCase().endsWith(".pptx") ? ("slides" as const) : null;
	});
	const isPdf = $derived(
		file.mime.split(";")[0]?.trim().toLowerCase() === "application/pdf" ||
			file.name.toLowerCase().endsWith(".pdf")
	);
	// Busy and error state of the side-pane previews (Office and PDF alike).
	let officeBusy = $state(false);
	let officeError = $state<string | null>(null);

	// A PDF that cannot be shown (too large, gone) falls back to the details panel.
	let pdfFailed = $state(false);

	// What the side pane's Download saves: the message's own file, under its real name.
	// A recording or upload still in the composer is a blob URL, minted below at the same
	// moment; a stored one is the store's URL.
	function sideDownload(): { url: string; name: string } | undefined {
		const url = file.binary
			? URL.createObjectURL(file.binary)
			: file.type === "base64"
				? `data:${file.mime || "application/octet-stream"};base64,${file.value}`
				: urlOf(file.value);
		return { url, name: file.name };
	}

	const attachmentHost = getPdfAttachmentHost();

	/** The waits between tries when the status of an open preview's attachment gets no answer. */
	const STATUS_RETRY_WAITS_MS = [500, 1500, 4000];
	let destroyed = false;
	onDestroy(() => (destroyed = true));

	/**
	 * An attached PDF of the user's own chat can be edited, on its newest version only. Not a
	 * file still in the composer, another surface's store, a read-only view or a withheld file.
	 */
	async function pdfAttachment(
		/** Ask again after a failed request while this holds. */
		wanted?: () => boolean
	): Promise<PdfAttachmentPreview | undefined> {
		if (file.type !== "hash" || canClose || file.binary || fileBaseUrl !== undefined) return;
		const conversationId = attachmentHost?.conversationId();
		const messageId = attachmentHost?.answerMessageId();
		const { value: sha256, name, version = 1 } = file;
		if (!conversationId || !messageId || file.withheld || !/\.pdf$/i.test(name)) return;
		const ask = () => fetchPdfAttachmentStatus({ conversationId, name, sha256, messageId });
		let status = await ask();
		for (const wait of STATUS_RETRY_WAITS_MS) {
			if (status || !wanted?.()) break;
			await new Promise((resolve) => setTimeout(resolve, wait));
			if (!wanted()) break;
			status = await ask();
		}
		if (!status) return;
		const newer = (found: typeof status) => ({
			newer: found.origin === "attachment" ? ("attached" as const) : ("saved" as const),
			openNewest: found.origin === "output" && attachmentHost?.hasFile(name) === true,
		});
		if (!status.latest) return { sha256, name, ...newer(status) };
		return {
			sha256,
			name,
			edit: {
				conversationId,
				version: { name, sha256, version, messageId, size: 0 },
				stillLatest: async () => {
					const now = await ask();
					// Unknown: the server checks again on Save.
					if (!now || now.latest) return true;
					const shown = sidePane.preview?.attachment;
					if (shown?.sha256 === sha256) Object.assign(shown, newer(now));
					return false;
				},
			},
		};
	}

	/**
	 * A preview opened while the file was still being sent: it has no attachment yet. The reload at
	 * the end of the turn makes this chip's file a stored one, and the open preview gets it then.
	 */
	let openedUnsent = $state.raw<FencePreview | null>(null);
	const stillShown = (preview: FencePreview) =>
		sidePane.open && sidePane.view === "preview" && sidePane.preview === preview;

	/** Added to the open preview itself, not opened again: the viewer keeps its place and focus. */
	async function addAttachment(preview: FencePreview): Promise<void> {
		if (file.type !== "hash" || !stillShown(preview)) return;
		// Saving names the stored file as the base of what is on screen: they must be the same bytes.
		if (sha256HexSync(dataUrlBytes(preview.content)) !== file.value) return;
		const wanted = () => !destroyed && stillShown(preview);
		const attachment = await pdfAttachment(wanted);
		if (attachment && wanted()) preview.attachment = attachment;
	}

	$effect(() => {
		const preview = openedUnsent;
		if (!preview || file.type !== "hash") return;
		untrack(() => {
			openedUnsent = null;
			void addAttachment(preview);
		});
	});

	async function openPdfPreview(): Promise<void> {
		if (officeBusy) return;
		// The same attachment, open with unsaved changes: leave it as it is.
		if (
			file.type === "hash" &&
			sidePane.open &&
			sidePane.view === "preview" &&
			sidePane.preview?.attachment?.sha256 === file.value &&
			sidePane.artifactEditGuard?.dirty()
		) {
			return;
		}
		officeBusy = true;
		officeError = null;
		pdfFailed = false;
		try {
			let source: string | Blob;
			if (file.binary) source = file.binary;
			else if (file.type === "hash") source = urlOf(file.value);
			else {
				const bin = atob(file.value);
				const bytes = new Uint8Array(bin.length);
				for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
				source = new Blob([bytes], { type: "application/pdf" });
			}
			const unsent = file.type !== "hash";
			const attachment = await pdfAttachment();
			const before = sidePane.preview;
			sidePane.openPreview({
				...(await pdfPayloadFromSource(file.name, source)),
				download: sideDownload(),
				...(attachment ? { attachment } : {}),
			});
			// Not when the pane stayed with what it had (unsaved changes).
			if (unsent && !canClose && sidePane.preview !== before) openedUnsent = sidePane.preview;
		} catch (err) {
			officeError = err instanceof Error ? err.message : m["chat.uploaded.preview_unavailable"]();
			pdfFailed = true;
			showModal = true;
		} finally {
			officeBusy = false;
		}
	}

	async function openOfficePreview(): Promise<void> {
		if (!officeMode || officeBusy) return;
		officeBusy = true;
		officeError = null;
		try {
			const fileUrl = urlOf(file.value);
			if (officeMode === "pdf") {
				sidePane.openPreview({
					...(await pdfPayloadFor(
						file.name,
						previewUrlFor(page.params.id ?? "", file.value, file.name)
					)),
					download: sideDownload(),
				});
			} else {
				const res = await fetch(fileUrl);
				if (!res.ok) throw new Error(m["chat.uploaded.gone"]());
				sidePane.openPreview({
					...(await slidesPayloadFor(file.name, new Uint8Array(await res.arrayBuffer()))),
					download: sideDownload(),
				});
			}
		} catch (err) {
			officeError = err instanceof Error ? err.message : m["chat.uploaded.preview_unavailable"]();
		} finally {
			officeBusy = false;
		}
	}

	// Audio: a chip with a badge and the duration when it is known; a stored
	// one opens a panel with the player and the transcript made at upload.
	// A recording sent in this turn carries the file itself (`binary`), not
	// base64: play it through an object URL, revoked when the chip goes away.
	let objectUrl = $state<string | null>(null);
	$effect(() => {
		const blob = file.binary;
		if (!blob || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
		const url = URL.createObjectURL(blob);
		objectUrl = url;
		return () => {
			URL.revokeObjectURL(url);
			objectUrl = null;
		};
	});
	const audioSrc = $derived(
		file.binary
			? (objectUrl ?? "")
			: file.type === "base64"
				? `data:${file.mime};base64,${file.value}`
				: urlOf(file.value)
	);
	let measured = $state<number | null>(null);
	const audioSeconds = $derived(file.audio?.durationSeconds ?? measured);

	function formatDuration(seconds: number): string {
		const total = Math.max(0, Math.round(seconds));
		const h = Math.floor(total / 3600);
		const mm = Math.floor((total % 3600) / 60);
		const ss = String(total % 60).padStart(2, "0");
		return h > 0 ? `${h}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
	}

	// Without a recorded duration (a file still in the composer), ask the
	// browser for the file's own metadata. Best effort: no duration is fine.
	$effect(() => {
		if (
			!isAudio(file.mime) ||
			!audioSrc ||
			file.audio?.durationSeconds ||
			typeof Audio === "undefined"
		)
			return;
		let probe: HTMLAudioElement | null = null;
		try {
			probe = new Audio();
			probe.preload = "metadata";
			probe.onloadedmetadata = () => {
				if (probe && Number.isFinite(probe.duration) && probe.duration > 0) {
					measured = probe.duration;
				}
			};
			probe.src = audioSrc;
		} catch {
			/* no metadata, no duration */
		}
		return () => {
			if (probe) {
				probe.onloadedmetadata = null;
				probe.removeAttribute("src");
			}
		};
	});

	let transcript = $state<{ state: "loading" | "ready" | "none" | "failed"; text: string }>({
		state: "loading",
		text: "",
	});

	async function loadTranscript(): Promise<void> {
		if (file.type !== "hash" || !file.extracted) {
			transcript = { state: "none", text: "" };
			return;
		}
		transcript = { state: "loading", text: "" };
		try {
			const res = await fetch(urlOf(file.extracted.value));
			if (!res.ok) throw new Error(String(res.status));
			transcript = { state: "ready", text: await res.text() };
		} catch {
			transcript = { state: "failed", text: "" };
		}
	}

	const audioPanel = $derived(isAudio(file.mime) && file.type === "hash");

	// A file with no preview of its own still opens something: a small panel
	// with its details and a download. Videos play in their chip, so they keep it.
	// A privacy-withheld file opens nothing: its bytes are not served.
	const withheld = $derived(file.type === "hash" ? file.withheld : undefined);
	const hasPreview = $derived(
		!withheld &&
			(isImage(file.mime) || isPlainText(file.mime) || officeMode !== null || audioPanel || isPdf)
	);
	const detailsPanel = $derived(
		!withheld && (pdfFailed || (!hasPreview && !isVideo(file.mime) && !isAudio(file.mime)))
	);
	let isClickable = $derived(hasPreview || detailsPanel);

	const fileUrl = $derived(
		file.binary
			? (objectUrl ?? "")
			: file.type === "base64"
				? `data:${file.mime || "application/octet-stream"};base64,${file.value}`
				: urlOf(file.value)
	);
	const fileBytes = $derived(
		file.binary
			? file.binary.size
			: file.type === "base64"
				? Math.floor((file.value.length * 3) / 4)
				: null
	);
	// The picture tile: a small version for a stored image, and the group's say on when it shows.
	const imageGroup = getImageGroup();
	const tileId = $props.id();
	const inGroup = $derived(
		imageGroup !== undefined &&
			file.type === "hash" &&
			!file.binary &&
			isImage(file.mime) &&
			!withheld
	);
	let tileImg = $state<HTMLImageElement>();
	let thumbFailed = $state(false);
	let tileBroken = $state(false);
	const tileSrc = $derived(
		file.type === "hash" &&
			fileBaseUrl === undefined &&
			!thumbFailed &&
			!file.binary &&
			isThumbnailable(file.mime)
			? fileUrl + "?thumb=320"
			: file.type === "base64"
				? `data:${file.mime};base64,${file.value}`
				: fileUrl
	);
	const tileShown = $derived(
		!inGroup || (imageGroup?.revealed === true && imageGroup.state(tileId) === "loaded")
	);
	const tileSkeleton = $derived(
		inGroup &&
			!tileShown &&
			imageGroup !== undefined &&
			(imageGroup.shimmer || (imageGroup.revealed && imageGroup.state(tileId) === "pending"))
	);
	$effect(() => {
		if (!inGroup || !imageGroup) return;
		const group = imageGroup;
		group.register(tileId);
		return () => group.unregister(tileId);
	});
	// A picture that finished before the page hydrated fired its events unheard; Svelte replays them
	// during hydration and the check below sees the same state, so each outcome is taken once per
	// source (a second call for the same source would count a failed thumbnail as a failed original).
	let handledSrc = "";
	$effect(() => {
		if (!inGroup || !tileImg) return;
		void tileSrc;
		if (tileImg.complete) {
			if (tileImg.naturalWidth > 0) tileLoaded();
			else tileError();
		}
	});
	function claim(event?: Event): boolean {
		const target = event?.currentTarget;
		// An event of a picture element that has since been replaced (see the key below).
		if (
			target instanceof HTMLImageElement &&
			(!target.isConnected || target.getAttribute("src") !== tileSrc)
		)
			return false;
		if (handledSrc === tileSrc) return false;
		handledSrc = tileSrc;
		return true;
	}
	function tileLoaded(event?: Event): void {
		if (!claim(event)) return;
		const img = tileImg;
		const done = () => imageGroup?.settle(tileId, true);
		if (img && typeof img.decode === "function") img.decode().then(done, done);
		else done();
	}
	function tileError(event?: Event): void {
		if (!claim(event)) return;
		// No thumbnail (an older server, a picture it refuses): try the original once.
		if (!thumbFailed && tileSrc !== fileUrl && file.type === "hash") {
			thumbFailed = true;
			return;
		}
		tileBroken = true;
		imageGroup?.settle(tileId, false);
	}
	function formatSize(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
	}

	function activate(): void {
		if (!isClickable) return;
		if (isPdf && officeMode === null) void openPdfPreview();
		else if (officeMode !== null) void openOfficePreview();
		else {
			if (audioPanel) void loadTranscript();
			showModal = true;
		}
	}
</script>

{#snippet downloadLink(extra: string)}
	<!-- The same link in every overlay: the file's real name, the same URL as the chip's. -->
	<a
		href={fileUrl}
		download={file.name}
		class="flex items-center gap-1.5 rounded-lg border border-white/25 bg-black px-3 py-1.5 text-sm text-white {extra}"
		data-testid="file-download"
		onclick={(e) => e.stopPropagation()}
	>
		<LucideDownload />
		{m["chat.uploaded.download"]()}
	</a>
{/snippet}

{#snippet link(text: string)}<a href={`${base}/settings`} class="underline">{text}</a>{/snippet}

{#if showModal && isClickable}
	<!-- show the image file full screen, click outside to exit -->
	<Modal width="xl:max-w-[75dvw]" onclose={() => (showModal = false)}>
		{#if detailsPanel}
			<div class="flex w-full flex-col gap-3 p-4" data-testid="file-details">
				<div class="flex items-center gap-2">
					<LucideFile class="flex-none text-ink-muted" />
					<h3 class="truncate text-lg font-semibold">{file.name}</h3>
					<button
						class="ml-auto text-xl text-ink-faint hover:text-ink"
						aria-label={m["app.close"]()}
						onclick={() => (showModal = false)}
					>
						<LucideX class="text-xl" />
					</button>
				</div>
				<p class="text-sm text-ink-faint" data-testid="file-details-meta">
					{file.mime || m["chat.uploaded.unknown_kind"]()}{#if fileBytes !== null}
						· {formatSize(fileBytes)}{/if}
				</p>
				{#if file.type === "hash" && file.readerFallback}
					<p class="text-sm text-warn" data-testid="reader-fallback">
						{m["chat.uploaded.reader_fallback"]({ name: file.readerModel ?? "" })}
					</p>
				{:else if file.type === "hash" && file.readerModel}
					<p class="text-sm text-ink-faint" data-testid="reader-used">
						{m["chat.uploaded.reader_used"]({ name: file.readerModel })}
					</p>
				{/if}
				<p class="text-sm text-ink-faint">
					{pdfFailed && officeError ? officeError : m["chat.uploaded.no_preview"]()}
				</p>
				<div class="flex flex-wrap gap-2">
					{@render downloadLink("")}
				</div>
			</div>
		{:else if audioPanel}
			<div class="flex w-full flex-col gap-3 p-4" data-testid="audio-panel">
				<div class="flex items-center gap-2">
					<IconMic class="flex-none text-ink-muted" />
					<h3 class="truncate text-lg font-semibold">{file.name}</h3>
					{#if audioSeconds}
						<span class="text-sm text-ink-faint tabular-nums">{formatDuration(audioSeconds)}</span>
					{/if}
					<button
						class="ml-auto text-xl text-ink-faint hover:text-ink"
						aria-label={m["chat.uploaded.close_audio"]()}
						onclick={() => (showModal = false)}
					>
						<LucideX class="text-xl" />
					</button>
				</div>
				<audio controls preload="metadata" src={audioSrc} class="w-full"></audio>
				<h4 class="text-sm font-medium">{m["chat.uploaded.transcript"]()}</h4>
				{#if transcript.state === "loading"}
					<p class="text-sm text-ink-faint">{m["chat.uploaded.transcript_loading"]()}</p>
				{:else if transcript.state === "ready"}
					<pre
						class="max-h-[50dvh] overflow-y-auto font-sans text-sm wrap-break-word whitespace-pre-wrap"
						data-testid="audio-transcript">{transcript.text}</pre>
				{:else if transcript.state === "failed"}
					<p class="text-sm text-warn">
						{m["chat.uploaded.transcript_failed"]()}
					</p>
				{:else}
					<p class="text-sm text-ink-faint">
						{file.extractionError?.reason ?? m["chat.uploaded.transcript_none"]()}
					</p>
				{/if}
				<div class="flex flex-wrap gap-2">
					{@render downloadLink("")}
				</div>
			</div>
		{:else if isImage(file.mime)}
			<div class="relative">
				{#if file.type === "hash"}
					<img src={urlOf(file.value)} alt={m["chat.uploaded.input_alt"]()} class="aspect-auto" />
				{:else}
					<!-- handle the case where this is a base64 encoded image -->
					<img
						src={`data:${file.mime};base64,${file.value}`}
						alt={m["chat.uploaded.input_alt"]()}
						class="aspect-auto"
					/>
				{/if}
				{@render downloadLink("absolute right-3 bottom-3 shadow-md")}
			</div>
		{:else if isPlainText(file.mime)}
			<div class="relative flex h-full w-full flex-col gap-2 p-4">
				<div class="flex items-center gap-1 pr-8">
					<LucideFileText />
					<h3 class="text-lg font-semibold">{file.name}</h3>
					{@render downloadLink("ml-3 mr-8")}
				</div>
				{#if file.mime === "application/vnd.chatui.clipboard"}
					<p class="text-sm text-ink-faint">
						<Rich parts={m["chat.uploaded.paste_hint"].parts()} tags={{ link }} />
					</p>
				{/if}
				<button
					class="absolute top-4 right-4 text-xl text-ink-faint hover:text-ink"
					onclick={() => (showModal = false)}
				>
					<LucideX class="text-xl" />
				</button>
				{#if file.type === "hash"}
					{#await fetch(urlOf(file.value)).then((res) => res.text())}
						<div class="flex h-full w-full items-center justify-center">
							<LucideLoaderCircle class="animate-spin text-xl" />
						</div>
					{:then result}
						<pre
							class="w-full pt-0 text-xs wrap-break-word whitespace-pre-wrap"
							class:font-sans={file.mime === "text/plain" ||
								file.mime === "application/vnd.chatui.clipboard"}
							class:font-mono={file.mime !== "text/plain" &&
								file.mime !== "application/vnd.chatui.clipboard"}>{result}</pre>
					{/await}
				{:else}
					<pre
						class="w-full pt-0 text-xs wrap-break-word whitespace-pre-wrap"
						class:font-sans={file.mime === "text/plain" ||
							file.mime === "application/vnd.chatui.clipboard"}
						class:font-mono={file.mime !== "text/plain" &&
							file.mime !== "application/vnd.chatui.clipboard"}>{atob(file.value)}</pre>
				{/if}
			</div>
		{/if}
	</Modal>
{/if}

<div
	onclick={activate}
	onkeydown={(e) => {
		if (!isClickable) {
			return;
		}
		if (e.key === "Enter" || e.key === " ") {
			activate();
		}
	}}
	class:clickable={isClickable}
	role="button"
	tabindex="0"
>
	<div class="group relative flex items-center rounded-xl shadow-xs">
		{#if isImage(file.mime) && !withheld}
			<!-- A fixed box, so the row never changes size while the pictures load. The tiles of one
			     message appear together (`imageGroup.ts`) and the picture is a small one (`?thumb=`):
			     the full image is what the lightbox and the download open. -->
			<div
				class="relative h-36 w-28 flex-none overflow-hidden rounded-xl"
				data-testid="message-image-tile"
				data-shown={tileShown}
			>
				{#if tileBroken}
					<div
						class="grid h-full w-full place-items-center bg-sunken text-ink-faint"
						title={file.name}
					>
						<LucideFile class="text-3xl" />
					</div>
				{:else}
					<!-- A new element for the original after a refused thumbnail: events of the old one are stale. -->
					{#key tileSrc}
						<img
							bind:this={tileImg}
							src={tileSrc}
							alt={file.name}
							class="h-36 w-28 object-cover transition-opacity duration-200 motion-reduce:transition-none"
							class:opacity-0={!tileShown}
							onload={tileLoaded}
							onerror={tileError}
						/>
					{/key}
					{#if tileSkeleton}
						<Skeleton
							variant="block"
							width="100%"
							height="100%"
							class="absolute inset-0 rounded-none"
						/>
					{/if}
				{/if}
			</div>
		{:else if isAudio(file.mime) && !withheld}
			<div
				class="flex h-14 w-72 items-center gap-2 overflow-hidden rounded-xl border border-line bg-surface p-2"
				class:file-hoverable={isClickable}
				data-testid="audio-chip"
				aria-label={audioPanel ? m["chat.uploaded.audio_open"]({ name: file.name }) : undefined}
			>
				<div class="grid size-10 flex-none place-items-center rounded-lg bg-sunken">
					<IconMic class="text-base text-ink-muted" />
				</div>
				<dl class="flex flex-col items-start truncate leading-tight">
					<dd class="text-sm">{truncateMiddle(file.name, 28)}</dd>
					<dt class="flex items-center gap-1.5 text-xs text-ink-faint">
						<span
							class="rounded bg-sunken px-1 text-xs font-medium tracking-wide text-ink-muted uppercase"
							data-testid="audio-badge">{m["chat.uploaded.audio_badge"]()}</span
						>
						{#if audioSeconds}
							<span data-testid="audio-duration" class="tabular-nums"
								>{formatDuration(audioSeconds)}</span
							>
						{/if}
					</dt>
				</dl>
			</div>
		{:else if isVideo(file.mime) && !withheld}
			<div class="w-72 overflow-clip rounded-xl border border-line bg-surface">
				<!-- svelte-ignore a11y_media_has_caption -->
				<video
					src={file.type === "base64"
						? `data:${file.mime};base64,${file.value}`
						: urlOf(file.value)}
					controls
				></video>
			</div>
		{:else if isPlainText(file.mime) && !withheld}
			<div
				class="flex h-14 w-64 items-center gap-2 overflow-hidden rounded-xl border border-line bg-surface p-2 2xl:w-72"
				class:file-hoverable={isClickable}
			>
				<div class="grid size-10 flex-none place-items-center rounded-lg bg-sunken">
					<LucideFileText class="text-base text-ink-muted" />
				</div>
				<dl class="flex flex-col items-start truncate leading-tight">
					<dd class="text-sm">
						{truncateMiddle(file.name, 28)}
					</dd>
					{#if file.mime === "application/vnd.chatui.clipboard"}
						<dt class="text-xs text-ink-faint">{m["chat.uploaded.pasted"]()}</dt>
					{:else}
						<dt class="text-xs text-ink-faint">{file.mime}</dt>
					{/if}
				</dl>
			</div>
		{:else if file.mime === "application/octet-stream" && !withheld}
			<div
				class="flex h-14 w-72 items-center gap-2 overflow-hidden rounded-xl border border-line bg-surface p-2"
				class:file-hoverable={isClickable}
			>
				<div class="grid size-10 flex-none place-items-center rounded-lg bg-sunken">
					<LucideFile class="text-base text-ink-muted" />
				</div>
				<dl class="flex grow flex-col truncate leading-tight">
					<dd class="text-sm">
						{truncateMiddle(file.name, 28)}
					</dd>
					<dt class="text-xs text-ink-faint">{m["chat.uploaded.unknown_kind"]()}</dt>
				</dl>
				<a
					href={file.type === "base64"
						? `data:application/octet-stream;base64,${file.value}`
						: urlOf(file.value)}
					download={file.name}
					class="ml-auto flex-none"
					onclick={(e) => e.stopPropagation()}
				>
					<LucideDownload class="text-base text-ink-muted" />
				</a>
			</div>
		{:else}
			<div
				class="flex h-14 w-72 items-center gap-2 overflow-hidden rounded-xl border border-line bg-surface p-2"
				class:file-hoverable={isClickable}
			>
				<div class="grid size-10 flex-none place-items-center rounded-lg bg-sunken">
					<LucideFile class="text-base text-ink-muted" />
				</div>
				<dl class="flex flex-col items-start truncate leading-tight">
					<dd class="text-sm">
						{truncateMiddle(file.name, 28)}
					</dd>
					{#if officeError}
						<dt class="text-xs text-warn">{officeError}</dt>
					{:else if officeBusy}
						<dt class="text-xs text-ink-faint">{m["chat.uploaded.preparing"]()}</dt>
					{:else if withheld}
						<dt
							class="max-w-full truncate text-xs text-warn"
							data-testid="withheld-chip"
							title={withheld.pipeline
								? m["chat.uploaded.withheld_pipeline"]({
										rule: withheld.rule,
										pipeline: withheld.pipeline,
									})
								: undefined}
						>
							{m["chat.uploaded.withheld"]({ rule: withheld.rule })}
						</dt>
					{:else}
						<dt class="text-xs text-ink-faint">{file.mime}</dt>
					{/if}
					{#if withheld && canDownloadWithheld && !fileBaseUrl}
						<dt class="max-w-full truncate text-xs">
							<button
								type="button"
								class="text-ink-muted underline hover:text-ink"
								data-testid="withheld-download"
								disabled={withheldBusy}
								onclick={downloadWithheld}
							>
								{m["chat.uploaded.withheld_download"]()}
							</button>
							{#if withheldError}
								<span class="text-warn">{m["chat.uploaded.withheld_download_failed"]()}</span>
							{/if}
						</dt>
					{/if}
					{#if file.type === "hash" && file.readerModel}
						<dt class="max-w-full truncate text-xs text-ink-faint" data-testid="reader-used-chip">
							{m["chat.uploaded.reader_used"]({ name: file.readerModel })}
						</dt>
					{/if}
				</dl>
			</div>
		{/if}
		<!-- add a button on top that removes the image -->
		{#if canClose}
			<button
				class="absolute -top-2 -right-2 z-10 grid size-6 place-items-center rounded-full border bg-black group-hover:visible"
				class:invisible={navigator.maxTouchPoints === 0}
				onclick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					onclose?.();
				}}
			>
				<LucideX class=" text-xs  text-white" />
			</button>
		{/if}
	</div>
</div>
