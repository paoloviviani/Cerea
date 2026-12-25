<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { onDestroy, untrack } from "svelte";
	import { beforeNavigate } from "$app/navigation";
	import DOMPurify from "isomorphic-dompurify";

	import type { ArtifactKind, ArtifactRegistry, ArtifactVersion } from "#lib/utils/artifacts.ts";
	import type { FileArtifactRegistry, FileArtifactVersion } from "#lib/utils/fileArtifacts.ts";
	import {
		filePreviewKindFor,
		fileKindLabel as extensionKindLabel,
		fileKindOf,
	} from "#lib/utils/filePreview.ts";
	import type { MessageArtifactDraftUpdate } from "#lib/types/MessageUpdate.ts";
	import type { PaneItem } from "#lib/utils/paneItems.ts";
	import {
		artifactFileName,
		isPreviewableKind,
		normalizeArtifactKind,
	} from "#lib/utils/artifacts.ts";
	import { artifactRunKey } from "#lib/utils/execution/keys.ts";
	import { getArtifactRunsStore } from "#lib/utils/execution/artifactRuns.svelte.ts";
	import {
		describeRunFiles,
		noteLiveRunFiles,
		recordRunFiles,
		uploadAndDescribe,
	} from "#lib/utils/execution/runFiles.ts";
	import { runFiles } from "#lib/stores/runFiles.svelte.ts";
	import RunOutput from "./RunOutput.svelte";
	import ExecutionFiles from "./ExecutionFiles.svelte";
	import MountedChips from "./MountedChips.svelte";
	import SlidesView from "./SlidesView.svelte";
	import type { OrgSlidePublic } from "#lib/utils/slides/themes.ts";
	import { summarizeNotLoaded } from "#lib/utils/pageBundle.ts";
	import { isCodeExecutionDisabled } from "#lib/utils/execution/codeExecutionDisabled.ts";
	import { diffLines, diffStats, renderDiffHtml } from "#lib/utils/artifactDiff.ts";
	import {
		buildArtifactSrcdoc,
		capturePreviewError,
		composeFixRequest,
		htmlScriptsBalanced,
		normalizePreviewError,
		PREVIEW_ALLOW,
		PREVIEW_SANDBOX,
		type CapturedPreviewError,
		type PreviewError,
	} from "#lib/utils/previewSrcdoc.ts";
	import { captureArtifactScreenshot, pngDataUrlToFile } from "#lib/utils/artifactCapture.ts";
	import { parseExternalUrl } from "#lib/utils/externalLink.ts";
	import { escapeHTML } from "#lib/utils/markedLight.ts";
	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import { StickToBottomController } from "#lib/utils/scroll/stickToBottom.ts";
	import { useIsDesktop } from "#lib/utils/isDesktop.svelte.ts";
	import { pendingComposerPayload } from "#lib/stores/pendingComposerPayload.ts";
	import { formatScreenshotNotes } from "#lib/utils/screenshotNotes.ts";
	import { error as errorStore } from "#lib/stores/errors.ts";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";

	import ArtifactEditor from "./ArtifactEditor.svelte";
	import { AgentEditRefused, agentEditMessage, type AgentEditHooks } from "#lib/utils/agentEdit.ts";
	import type { EditFailure } from "#lib/utils/agentArtifactsApi.ts";
	import { ArtifactEditLink } from "#lib/utils/artifactEditLink.svelte.ts";
	import DocumentExportMenu from "./DocumentExportMenu.svelte";
	import { showFileRefs } from "#lib/utils/documentFiles.ts";
	import { UrlDependency } from "#lib/types/UrlDependency.ts";
	import { safeInvalidate } from "#lib/utils/safeInvalidate.ts";
	import { paneHistory } from "#lib/utils/paneHistory.svelte.ts";
	import { clientArtifactEdits } from "#lib/stores/artifactEdits.svelte.ts";
	import SidePane from "./SidePane.svelte";
	import PaneItemNav from "./PaneItemNav.svelte";
	import MarkdownRenderer from "./MarkdownRenderer.svelte";
	import TableGrid from "./TableGrid.svelte";
	import FileArtifactView from "./FileArtifactView.svelte";
	import CopyToClipBoardBtn from "../CopyToClipBoardBtn.svelte";
	import ExternalLinkModal from "../ExternalLinkModal.svelte";
	import HtmlPreviewModal from "../HtmlPreviewModal.svelte";
	import ScreenshotAnnotationModal from "./ScreenshotAnnotationModal.svelte";
	import ShareArtifactDialog from "../sharing/ShareArtifactDialog.svelte";
	import DeleteOlderVersionsModal from "./DeleteOlderVersionsModal.svelte";
	import { deleteOlderVersions } from "#lib/utils/artifactVersions.ts";
	import { prunedVersions } from "#lib/stores/prunedVersions.svelte.ts";
	import { pdfDraft } from "#lib/stores/pdfDraft.svelte.ts";

	import TypeTile from "#lib/components/artifacts/TypeTile.svelte";
	import { artifactIcon, artifactTag, fileIcon, fileTag } from "#lib/utils/artifactIcons.ts";
	import LucideX from "~icons/lucide/x";
	import LucideChevronLeft from "~icons/lucide/chevron-left";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import LucideCamera from "~icons/lucide/camera";
	import { cachedFileBytes, fileBaseName } from "#lib/utils/execution/fileIdentity.ts";
	import { triggerBrowserDownload } from "#lib/utils/fileBytes.ts";
	import LucideDownload from "~icons/lucide/download";
	import LucideShare2 from "~icons/lucide/share-2";
	import LucidePencil from "~icons/lucide/pencil";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import LucideMaximize2 from "~icons/lucide/maximize-2";
	import LucidePlay from "~icons/lucide/play";
	import LucideWrapText from "~icons/lucide/wrap-text";
	import LucideDiff from "~icons/lucide/diff";
	import LucideLoaderCircle from "~icons/lucide/loader-circle";

	interface Props {
		registry: ArtifactRegistry;
		/** Persisted `execute_code` outputs as versioned file artifacts. */
		fileRegistry: FileArtifactRegistry;
		/** Everything the pane can show, for the cross-item nav in the header. */
		items: PaneItem[];
		loading?: boolean;
		/** The last message of the branch shown, sent with a hand edit. */
		leafId?: string;
		/**
		 * Live `artifact`-tool drafts for the message currently receiving
		 * tokens (latest per tool call, stale ones already filtered out by the
		 * caller). Shown as a streaming block until the executed call's
		 * canonical block replaces them.
		 */
		drafts?: MessageArtifactDraftUpdate[];
		/** Whether the current model accepts image attachments (enables screenshot-to-chat) */
		canScreenshot?: boolean;
		/**
		 * Sends an ask-to-fix message directly to the chat, returning whether it
		 * was dispatched. Absent when the conversation can't accept messages
		 * (read-only, errored generation), which hides the ask-to-fix controls.
		 */
		onsend?: (text: string) => boolean;
		/**
		 * Whether a python cell's output files are kept (uploaded and recorded
		 * on the artifact's message), exactly as a chat code block's are. The
		 * owner's own chat only: never a share or a read-only view.
		 */
		canPersistFiles?: boolean;
		/**
		 * Where a file artifact's bytes are when they are not the conversation's output store: a
		 * file an agent showed and Cerea kept (ADR 0150 item 3), by the version. Absent for a chat.
		 */
		fileUrlFor?: (version: FileArtifactVersion) => string | undefined;
		/**
		 * "Delete older versions" where the artifact is not a chat's (the copies of a file an agent
		 * showed): called with the open identifier, answers how many it deleted and how many it kept
		 * because they have an active share link. Its presence is what offers the action there.
		 */
		deleteOlder?: (identifier: string) => Promise<{ deleted: number; keptShared: number }>;
		/**
		 * Share link… for a file an agent showed (ADR 0150 item 3): the registry entry and id of
		 * the version open (1-based), or undefined when Cerea holds no copy of that version (the
		 * file as it is on the computer now). Its presence is what offers the button there.
		 */
		agentShare?: (
			identifier: string,
			version: number
		) => { fileId: string; versionId: string; latest: number } | undefined;
		/**
		 * Editing a file an agent showed and writing it back to the computer (ADR 0150 item 4): the
		 * Markdown editor and the table grid of the chat, saving through the agent view. Its presence
		 * is what can offer Edit there, and only where it says so for the version open.
		 */
		agentEdit?: AgentEditHooks;
	}

	let {
		registry,
		fileRegistry,
		items,
		loading = false,
		leafId,
		drafts = [],
		canScreenshot = false,
		onsend,
		canPersistFiles = false,
		fileUrlFor,
		deleteOlder,
		agentShare,
		agentEdit,
	}: Props = $props();

	let artifact = $derived(
		sidePane.identifier ? registry.artifacts.get(sidePane.identifier) : undefined
	);
	let totalVersions = $derived(artifact?.versions.length ?? 0);
	// A deleted version (C122) keeps its number but shows nothing: a pinned one falls back to the latest.
	let displayVersionNumber = $derived.by(() => {
		const wanted =
			sidePane.version === null ? totalVersions : Math.min(sidePane.version, totalVersions);
		return artifact?.versions[wanted - 1]?.deleted ? totalVersions : wanted;
	});
	let version = $derived<ArtifactVersion | undefined>(
		artifact && displayVersionNumber > 0 ? artifact.versions[displayVersionNumber - 1] : undefined
	);
	// File artifacts share the artifact view (one pane, one axis): when the
	// open identifier names no text artifact, it may name a file.
	let fileArtifact = $derived(
		!artifact && sidePane.identifier ? fileRegistry.artifacts.get(sidePane.identifier) : undefined
	);
	let fileTotalVersions = $derived(fileArtifact?.versions.length ?? 0);
	let fileDisplayVersionNumber = $derived.by(() => {
		const wanted =
			sidePane.version === null ? fileTotalVersions : Math.min(sidePane.version, fileTotalVersions);
		return fileArtifact?.versions[wanted - 1]?.deleted ? fileTotalVersions : wanted;
	});
	let fileVersion = $derived<FileArtifactVersion | undefined>(
		fileArtifact && fileDisplayVersionNumber > 0
			? fileArtifact.versions[fileDisplayVersionNumber - 1]
			: undefined
	);
	// A PDF being edited stays on the pane: a newer version that arrives, or a gap while the
	// conversation is fetched again, never takes its place (see `PdfViewer`).
	let heldFile = $derived(
		pdfDraft.held && pdfDraft.held.identifier === sidePane.identifier
			? pdfDraft.held.version
			: undefined
	);
	// The version on screen: what the labels and Download speak of.
	let shownFileVersion = $derived(heldFile ?? fileVersion);
	let shownFileNumber = $derived(heldFile?.version ?? fileDisplayVersionNumber);
	let newerFile = $derived(
		heldFile && fileVersion && fileVersion.sha256 !== heldFile.sha256
			? fileVersion.sha256
			: undefined
	);
	// Opening a file or stepping to a version is the user's doing: a document with nothing to
	// lose gives way to what they asked for. Unsaved changes are never dropped without the
	// question, which the side pane's guard asks (and then lets go of the document itself).
	$effect(() => {
		void sidePane.revealNonce;
		void sidePane.version;
		untrack(() => {
			if (sidePane.artifactEditGuard?.dirty()) return;
			if (pdfDraft.held && fileVersion && pdfDraft.held.version.sha256 !== fileVersion.sha256) {
				pdfDraft.held = null;
			}
		});
	});
	let liveVersions = $derived(artifact?.versions.filter((v) => !v.deleted).length ?? 0);
	// Only the newest version of a file opens in the Office editor for editing; an older one opens read-only.
	let fileIsLatest = $derived(
		fileDisplayVersionNumber > 0 &&
			fileDisplayVersionNumber ===
				(fileArtifact?.versions.findLastIndex((v) => !v.deleted) ?? -2) + 1
	);
	let fileLiveVersions = $derived(fileArtifact?.versions.filter((v) => !v.deleted).length ?? 0);
	let isStreamingVersion = $derived(!!version && !version.complete);
	// Live tool-mode drafts for the open artifact: a create/rewrite still
	// streaming (no finalized version yet), an update in flight ("Editing…"),
	// or a call with no parsed args yet ("Writing…").
	let openDraft = $derived(
		sidePane.identifier ? drafts.findLast((d) => d.identifier === sidePane.identifier) : undefined
	);
	let pendingDraft = $derived(
		openDraft &&
			!artifact &&
			(openDraft.command === "create" || openDraft.command === "rewrite" || !openDraft.command)
			? openDraft
			: undefined
	);
	let editingDraft = $derived(
		openDraft && artifact && openDraft.command === "update" ? openDraft : undefined
	);
	let writingDraft = $derived(
		!version && !pendingDraft && drafts.some((d) => !d.identifier) ? true : false
	);

	// ----- preview source -----
	// What the preview tab renders: a version — or, before the executed call
	// has appended its canonical block, a tool-mode draft whose content has
	// finished streaming. A complete draft's content is what the call is about to
	// append (but for pictures named by file, which the server stores as references), so the preview carries over seamlessly
	// when the real version lands. `identity` keys the live-preview cadence: a
	// new version (or the draft handover) gets an immediate first paint.
	// The executed call's canonical block is itself typed in word by word, so a
	// version first exists as a truncated, still-streaming prefix of content the
	// complete draft already holds. Until that version completes, the draft stays
	// the preview source: swapping to the prefix would drop the finished preview
	// back to the code tab and rebuild it (resetting a table's sort and filter).
	let handoverDraft = $derived(
		version &&
			!version.complete &&
			openDraft?.contentComplete === true &&
			(openDraft.command === "create" || openDraft.command === "rewrite" || !openDraft.command)
			? openDraft
			: undefined
	);
	let draftSource = $derived.by(() => {
		const source = pendingDraft ?? handoverDraft;
		if (!source?.artifactType) return undefined;
		const kind = normalizeArtifactKind(source.artifactType);
		if (!isPreviewableKind(kind)) return undefined;
		return {
			kind,
			content: source.content,
			complete: source.contentComplete === true,
			identity: `draft:${source.toolCallId}`,
		};
	});
	// What copy and download carry: what the preview shows. During the handover
	// the version is a truncated prefix while the draft holds the finished
	// content, so exporting `version.content` would hand over a cut-off file.
	let exportContent = $derived(handoverDraft ? handoverDraft.content : version?.content);
	let previewSource = $derived.by(() => {
		if (handoverDraft && draftSource) return draftSource;
		if (version) {
			return {
				kind: version.type,
				// A page shown by the coding agent previews bundled with its files; its source
				// (Code tab, Copy, Download, diff) stays what the file says.
				content: version.previewContent ?? version.content,
				complete: version.complete,
				identity: `version:${version.identifier}:${version.version}`,
			};
		}
		return draftSource;
	});
	let previewable = $derived(!!previewSource && isPreviewableKind(previewSource.kind));
	let previewStreaming = $derived(!!previewSource && !previewSource.complete);
	// A document (Markdown) is shown and edited as a document, never as source: no Code tab (C273).
	let nativeDoc = $derived(previewSource?.kind === "markdown");
	let effectiveTab = $derived<"preview" | "code">(
		nativeDoc
			? "preview"
			: !previewable || (previewStreaming && !isLivePreviewKind(previewSource?.kind))
				? "code"
				: sidePane.userPinnedTab
					? sidePane.tab
					: "preview"
	);

	// ----- diff view for edit versions -----
	// Only `update` ops get a diff: they edit the previous version in place, so
	// the line diff is small and meaningful. Rewrites re-emit everything and
	// would mostly produce a wall of removed+added lines.
	let prevVersion = $derived(
		artifact && version && version.version > 1 ? artifact.versions[version.version - 2] : undefined
	);
	let canDiff = $derived(!!version?.complete && version?.op === "update" && !!prevVersion);
	let showingDiff = $derived(canDiff && sidePane.diffView);
	let diff = $derived(
		showingDiff && version && prevVersion
			? diffLines(prevVersion.content, version.content)
			: undefined
	);
	let stats = $derived(diff ? diffStats(diff) : undefined);

	// Close the panel if its artifact disappeared (e.g. branch switch, message
	// edit). Debounced: the registry can have transient gaps while a finished
	// generation is invalidated/refetched, and those must not close the panel.
	// Scoped to the artifact view: `identifier` outlives a switch to another view,
	// so without the check a vanishing artifact would close someone else's pane.
	$effect(() => {
		if (sidePane.open && sidePane.view === "artifact" && sidePane.identifier && !artifact) {
			// A file artifact with no text entry is a valid target, not a
			// disappearance — and neither is a still-streaming tool-mode draft, nor a gap
			// in the registry while a file is held for its editor.
			if (fileArtifact || heldFile || pendingDraft || writingDraft) return;
			const timer = setTimeout(() => sidePane.close(), 300);
			return () => clearTimeout(timer);
		}
	});

	// ----- responsive container -----
	// The frame itself is SidePane's; this is for the handlers below, which close
	// the pane on mobile where it would otherwise cover what they just sent.
	const isDesktop = useIsDesktop();

	// ----- code view: throttled highlighting while streaming -----
	let highlightedCode = $state("");
	let lastHighlightAt = 0;
	let highlightTimer: ReturnType<typeof setTimeout> | undefined;
	let codeScrollEl: HTMLElement | undefined = $state();

	/** Kinds whose preview can re-render while the content is still streaming. */
	function isLivePreviewKind(kind: ArtifactKind | undefined): boolean {
		return kind === "markdown" || kind === "svg" || kind === "mermaid" || kind === "html";
	}

	function hljsLanguageFor(v: ArtifactVersion): string | undefined {
		switch (v.type) {
			case "code":
				return v.language;
			case "html":
				return "html";
			case "svg":
				return "xml";
			case "markdown":
				return "markdown";
			case "react":
				return "typescript";
			case "mermaid":
				return undefined;
			case "table":
				// CSV has no highlighter: the code view shows escaped plain text.
				return undefined;
			case "slides":
				return "markdown";
		}
	}

	// The highlighter lives in the KaTeX/highlight.js chunk, which is kept out
	// of the entry bundle (see markedLight.ts). Load it the first time the
	// panel opens; until it resolves, code renders as escaped plain text and
	// the effect below re-runs automatically once the real highlighter lands.
	let highlightCode: ((text: string, lang?: string) => string) | undefined = $state();
	$effect(() => {
		if (!sidePane.open || highlightCode) return;
		import("#lib/utils/marked.ts")
			.then((markedModule) => {
				highlightCode = markedModule.highlightCode;
			})
			.catch(() => {
				// Chunk failed to load (offline, deploy rotation): keep escaped text
				// permanently rather than retrying on every effect re-run.
				highlightCode = (text: string) => escapeHTML(text);
			});
	});

	$effect(() => {
		if (!sidePane.open) return;
		const highlight = highlightCode ?? ((text: string) => escapeHTML(text));
		// A pending throttled run would paint stale content over whatever the
		// branches below decide to show
		clearTimeout(highlightTimer);
		if (!version) {
			// Don't hold the previous artifact's code while the new target has no
			// version yet (e.g. its opening tag just streamed in)
			highlightedCode = "";
			return;
		}
		if (diff) {
			// Diff view only exists for complete versions, so no throttling needed.
			// The highlighter runs on the full old/new contents so token colors
			// survive in the diff (multi-line constructs included).
			const lang = hljsLanguageFor(version);
			highlightedCode = DOMPurify.sanitize(renderDiffHtml(diff, (text) => highlight(text, lang)));
			lastHighlightAt = Date.now();
			return;
		}
		const content = version.content;
		const lang = hljsLanguageFor(version);
		const complete = version.complete;

		const run = () => {
			highlightedCode = DOMPurify.sanitize(highlight(content, lang));
			lastHighlightAt = Date.now();
		};

		if (complete) {
			run();
			return;
		}
		// While streaming, re-highlight at most ~6 times per second
		const elapsed = Date.now() - lastHighlightAt;
		if (elapsed >= 150) run();
		else highlightTimer = setTimeout(run, 150 - elapsed);
	});

	// ----- scroll anchoring -----
	// The scroll containers are reused across artifact/version switches and
	// across streaming, so without explicit anchoring the previous view's
	// position leaks into the next one (e.g. a version that streamed pinned to
	// the bottom leaves the next view opened at the bottom). Every distinct
	// view gets a deterministic anchor instead: streaming pins to the bottom,
	// diffs land on their first change, everything else starts at the top.

	// While streaming, the code view stays pinned to the bottom through a
	// StickToBottomController (growth follows are snaps — code arrives in
	// chunky highlight repaints, where a glide adds motion without
	// information). The controller owns detach/re-attach, so a user scrolling
	// up to read earlier output is never fought mid-gesture, re-attaching
	// catches up immediately, and content reflows (word-wrap toggle, panel
	// resize) re-pin only while actually following.
	let codeStick: StickToBottomController | null = null;
	$effect(() => {
		const el = codeScrollEl;
		if (!el) return;
		const controller = new StickToBottomController(el, {
			// The <code> child (kept block-level in the template so the size
			// observer actually fires) is what grows with streamed content —
			// the <pre> itself is h-full and never resizes.
			content: () => (el.firstElementChild as HTMLElement | null) ?? undefined,
		});
		// The anchor effect below decides each view's initial position; nothing
		// follows until a streaming view pins explicitly.
		controller.unpin();
		codeStick = controller;
		return () => {
			controller.destroy();
			if (codeStick === controller) codeStick = null;
		};
	});

	/** Scroll the code view so the first changed diff line is in view */
	function scrollToFirstChange(el: HTMLElement): boolean {
		const first = el.querySelector(".diff-line");
		if (!first) return false;
		const offset =
			first.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
		// Leave ~a quarter viewport of context above the change
		codeStick?.scrollTo(Math.max(0, offset - el.clientHeight / 4));
		return true;
	}

	// Anchor whenever the displayed view actually changes. The key is built
	// from stable primitives (not the version/diff objects, whose references
	// churn with every registry rebuild while other messages stream), plus the
	// container element itself since tab switches recreate it. `revealNonce`
	// bumps on every card click, so re-opening the same view also re-anchors.
	let codeAnchor: { key: string; el: HTMLElement } | undefined;
	$effect(() => {
		// Re-run once the rendered HTML is in sync so the anchor measures the
		// content it's anchoring
		void highlightedCode;
		const el = codeScrollEl;
		if (!el || effectiveTab !== "code" || !version) return;
		const key = `${sidePane.identifier}:${version.version}:${showingDiff ? "diff" : "full"}:${sidePane.revealNonce}`;
		if (codeAnchor && codeAnchor.key === key && codeAnchor.el === el) return;
		codeAnchor = { key, el };
		const streaming = isStreamingVersion;
		const diffed = showingDiff;
		// rAF: this effect can run in the same flush that set highlightedCode,
		// before {@html} has patched the DOM — measure after the next paint.
		// Not cancelled on re-run: re-runs for the same view return early above,
		// and a frame later the latest-scheduled anchor wins anyway.
		requestAnimationFrame(() => {
			if (!el.isConnected) return;
			if (streaming) {
				codeStick?.jumpToBottom();
				return;
			}
			if (diffed && scrollToFirstChange(el)) return;
			codeStick?.scrollTo(0);
		});
	});

	// The markdown preview reuses its scroll container across versions too;
	// start each version at the top.
	let previewScrollEl: HTMLElement | undefined = $state();
	let previewAnchor: { key: string; el: HTMLElement } | undefined;
	$effect(() => {
		const el = previewScrollEl;
		if (!el || !version) return;
		const key = `${sidePane.identifier}:${version.version}:${sidePane.revealNonce}`;
		if (previewAnchor && previewAnchor.key === key && previewAnchor.el === el) return;
		previewAnchor = { key, el };
		el.scrollTop = 0;
	});

	onDestroy(() => {
		clearTimeout(highlightTimer);
		clearTimeout(previewTimer);
	});

	// ----- live preview -----
	const previewChannel = `artifact_${Math.random().toString(36).slice(2)}`;
	let iframeEl: HTMLIFrameElement | undefined = $state();
	let errors: CapturedPreviewError[] = $state([]);
	let externalLinkUrl = $state<URL | null>(null);

	// Live preview cadence: markdown, SVG and mermaid re-render at most once a
	// second while their content streams; HTML re-renders only once the stream
	// has paused this long (and never mid-script), so the iframe is not
	// reloaded on every token and never executes a half-written script.
	const LIVE_PREVIEW_INTERVAL_MS = 1000;
	const HTML_LIVE_PREVIEW_DEBOUNCE_MS = 1000;

	// Files a shown page names that were not bundled into it (ADR 0150 item 2)
	let notLoadedLeft = $derived(summarizeNotLoaded(version?.presented?.notLoaded ?? []));
	// What the preview actually renders: a snapshot of the preview source,
	// committed immediately on completion, on a new version's first paint and
	// at the live cadence while streaming. The preview body reads this, not
	// `previewSource`, so a fast token stream repaints at a bounded rate.
	let previewedKind = $state<ArtifactKind | undefined>();
	let previewedContent = $state<string | undefined>();
	let previewedComplete = $state(false);
	let lastPreviewAt = 0;
	let previewTimer: ReturnType<typeof setTimeout> | undefined;
	let previewedIdentity: string | undefined;

	let srcdoc = $derived.by(() => {
		if (!previewedKind || previewedContent === undefined) return undefined;
		if (
			previewedKind === "markdown" ||
			previewedKind === "code" ||
			previewedKind === "table" ||
			previewedKind === "slides"
		)
			return undefined;
		return buildArtifactSrcdoc(previewedKind, previewedContent, previewChannel);
	});

	$effect(() => {
		const source = previewSource;
		clearTimeout(previewTimer);
		if (!source) {
			// Don't hold the previous artifact's preview while the new target has
			// none (e.g. its opening tag just streamed in)
			previewedKind = undefined;
			previewedContent = undefined;
			previewedComplete = false;
			previewedIdentity = undefined;
			return;
		}
		if (!sidePane.open) return;
		const commit = () => {
			previewedKind = source.kind;
			previewedContent = source.content;
			previewedComplete = source.complete;
			previewedIdentity = source.identity;
			lastPreviewAt = Date.now();
		};
		if (source.complete || !isLivePreviewKind(source.kind)) {
			commit();
			return;
		}
		// A new version's first paint is immediate (also the draft → version
		// handover, whose content is identical, so the iframe does not reload);
		// HTML holds even for that until its script tags balance.
		if (source.identity !== previewedIdentity) {
			if (source.kind !== "html" || htmlScriptsBalanced(source.content)) {
				commit();
				return;
			}
		} else if (source.kind !== "html" && Date.now() - lastPreviewAt >= LIVE_PREVIEW_INTERVAL_MS) {
			commit();
			return;
		}
		const elapsed = Date.now() - lastPreviewAt;
		const delay =
			source.kind === "html"
				? HTML_LIVE_PREVIEW_DEBOUNCE_MS
				: Math.max(0, LIVE_PREVIEW_INTERVAL_MS - elapsed);
		previewTimer = setTimeout(() => {
			// The pause can land mid-script: hold the re-render until the tags
			// balance (the next chunk re-runs this effect) or the content completes.
			if (source.kind === "html" && !htmlScriptsBalanced(source.content)) return;
			commit();
		}, delay);
	});

	// Errors the iframe reported while its version was still incomplete, tied to
	// the srcdoc that produced them. An HTML preview can load the full content
	// during a stall before the closing tag; when the version then completes
	// with identical content the iframe does not reload, so these load-time
	// errors are the only record of that document's problems.
	let bufferedErrors: { srcdoc: string | undefined; errors: PreviewError[] } | undefined;
	let errorsSrcdoc: string | undefined;

	// Reset captured errors whenever the previewed document changes; promote the
	// buffered ones when the same document turns complete.
	$effect(() => {
		const current = srcdoc;
		const complete = previewedComplete;
		untrack(() => {
			if (current !== errorsSrcdoc) {
				errorsSrcdoc = current;
				errors = [];
			}
			if (bufferedErrors && bufferedErrors.srcdoc !== current) bufferedErrors = undefined;
			if (complete && bufferedErrors) {
				for (const e of bufferedErrors.errors) errors = capturePreviewError(errors, e);
				bufferedErrors = undefined;
			}
		});
	});

	// True once the iframe finished loading the current srcdoc. srcdoc
	// navigation is asynchronous, so right after a version switch the old
	// document still occupies the frame (and still answers on the shared
	// channel); capture stays disabled until the load event confirms the
	// displayed document is the one srcdoc describes.
	let previewLoaded = $state(false);
	$effect(() => {
		void srcdoc;
		previewLoaded = false;
	});

	type PreviewMessage = {
		type: string;
		channel: string;
		detail?: { message?: unknown; stack?: unknown; href?: unknown };
	};

	function onWindowMessage(ev: MessageEvent) {
		if (!iframeEl || ev.source !== iframeEl.contentWindow) return;
		const raw = ev.data as unknown;
		if (!raw || typeof raw !== "object") return;
		const data = raw as Partial<PreviewMessage>;
		if (data.channel !== previewChannel) return;
		if (data.type === "chatui.preview.openLink") {
			// Only honor link messages backed by a real user gesture (clicks inside
			// the iframe propagate activation to ancestor frames); artifact scripts
			// must not be able to pop the confirm without one
			if (navigator.userActivation && !navigator.userActivation.isActive) return;
			// The iframe runs untrusted generated code, so re-validate its href here
			externalLinkUrl = parseExternalUrl(data.detail?.href) ?? null;
			return;
		}
		if (data.type !== "chatui.preview.error") return;
		// While the previewed content streams, half-written code throws by
		// design (and a partial diagram fails to parse); only a completed
		// document's errors count toward the problems pill. Hold the earlier ones
		// until (and unless) this same document completes.
		const normalized = normalizePreviewError(data.detail);
		if (!previewedComplete) {
			const buffer: { srcdoc: string | undefined; errors: PreviewError[] } =
				bufferedErrors && bufferedErrors.srcdoc === srcdoc
					? bufferedErrors
					: { srcdoc, errors: [] };
			bufferedErrors = buffer;
			if (buffer.errors.length < 100) buffer.errors.push(normalized);
			return;
		}
		errors = capturePreviewError(errors, normalized);
	}

	// Sends the fix request as a chat message right away. On mobile the panel
	// is a fullscreen overlay that would hide both the sent message and the
	// streaming reply, so close it on send; the panel auto-reopens when the
	// fixed version starts streaming in (maybeAutoOpen). On desktop the chat is
	// visible next to the panel, which stays open to receive the fix.
	function sendFixRequest(text: string): boolean {
		const sent = onsend?.(text) ?? false;
		if (sent && !isDesktop.current) sidePane.close();
		return sent;
	}

	function askToFixErrors() {
		sendFixRequest(composeFixRequest(errors));
	}

	// ----- screenshot to chat -----
	// Only the live iframe preview can be captured, and only of a completed
	// version: a non-null srcdoc implies a previewable, non-markdown snapshot
	// on the preview tab, and the version guard keeps draft previews (whose
	// call may still fail) out of the screenshot path.
	let screenshotSupported = $derived(
		canScreenshot && !!version && effectiveTab === "preview" && !!srcdoc && previewLoaded
	);
	let capturing = $state(false);
	let pendingScreenshot = $state<{ dataUrl: string; fileName: string; subject: string } | null>(
		null
	);

	async function screenshotPreview() {
		// pendingScreenshot guard: a capture resolving while the annotation modal
		// is already open would silently swap the image under the user.
		// previewLoaded guard: before the iframe committed the current srcdoc,
		// the previous document would answer the request under the new name.
		if (!iframeEl || capturing || pendingScreenshot || !previewLoaded || !artifact) return;
		capturing = true;
		// Freeze name and subject now: a new version can stream in (or the user
		// can navigate) while the annotation modal is open
		const slug = artifact.identifier.replace(/[^a-zA-Z0-9_-]+/g, "-") || "artifact";
		const fileName = `${slug}-v${displayVersionNumber}-screenshot.png`;
		const subject = `"${version?.title ?? artifact.identifier}" (v${displayVersionNumber})`;
		const requestedSrcdoc = srcdoc;
		try {
			// Transparent documents composite over the iframe's own backing, so
			// passing its computed background keeps the shot true to what the
			// user sees in light and dark mode
			const backing = getComputedStyle(iframeEl).backgroundColor;
			const dataUrl = await captureArtifactScreenshot(iframeEl, previewChannel, backing);
			// The channel survives srcdoc swaps, so a version switch (streaming
			// edit, version nav) mid-capture would answer from the replacement
			// document; a shot of a different document must not be attached
			// under the frozen file name
			if (srcdoc !== requestedSrcdoc) {
				throw new Error(m["chat.panel.changed"]());
			}
			pendingScreenshot = { dataUrl, fileName, subject };
		} catch (err) {
			errorStore.set(
				m["chat.panel.capture_failed"]({
					detail: err instanceof Error ? err.message : m["chat.panel.unexpected"](),
				})
			);
		} finally {
			capturing = false;
		}
	}

	function attachScreenshot(annotatedDataUrl: string, notes: string[]) {
		const shot = pendingScreenshot;
		if (!shot) return;
		pendingComposerPayload.set({
			files: [pngDataUrlToFile(annotatedDataUrl, shot.fileName)],
			// Numbered to match the badges baked into the image; the subject header
			// keeps blocks apart when several annotated screenshots share a draft
			text: formatScreenshotNotes(notes, shot.subject),
		});
		pendingScreenshot = null;
		// On mobile the panel overlays the chat; close it so the attachment is visible
		if (!isDesktop.current) sidePane.close();
	}

	// ----- execution of python code cells -----
	// An artifact the model emitted as `<artifact type="code" language="python">`
	// is an executable cell: it runs in the same worker sandbox as chat code
	// blocks, and its output is kept per version (persisted under a content
	// hash, so navigating versions shows each version its own result).
	const artifactRuns = getArtifactRunsStore();
	const PYTHON_LANGUAGES = new Set(["python", "py", "python3", "ipython"]);
	// Not on the coding-agent surface: a .py the agent showed is its file, shown as code, and
	// the browser's Pyodide is not where it runs (and there is no conversation to mount files from).
	const executionDisabled = isCodeExecutionDisabled();
	let pythonCell = $derived(
		!executionDisabled &&
			!!version &&
			version.type === "code" &&
			PYTHON_LANGUAGES.has((version.language ?? "").trim().toLowerCase()) &&
			version.content.length > 0
	);
	let cellRunKey = $derived(
		pythonCell && version && artifact
			? artifactRunKey(artifact.identifier, version.version, version.content)
			: ""
	);
	let cellRunState = $derived(
		artifactRuns && cellRunKey ? artifactRuns.get(cellRunKey) : undefined
	);
	let cellSpinner = $derived(
		!!cellRunState &&
			(cellRunState.status === "loading" ||
				cellRunState.status === "running" ||
				cellRunState.status === "queued")
	);

	function runCell() {
		if (!artifactRuns || !artifact || !version || !pythonCell) return;
		artifactRuns.run(artifact.identifier, version.version, version.content, { force: true });
	}

	// Auto-run mirrors chat blocks: a python cell that streamed in while the
	// panel watched it executes once it completes; a version navigated to from
	// history keeps its Run button and any output it already has. The effect
	// reads only props/layout state — the run state write must not re-trigger
	// it (see runs.svelte.ts on the untracked-read rule).
	const liveSeenCells = new Set<string>();
	$effect(() => {
		if (!pythonCell || !cellRunKey || !version) return;
		if (loading && !version.complete) {
			liveSeenCells.add(cellRunKey);
			return;
		}
		if (!loading && version.complete && liveSeenCells.has(cellRunKey) && artifactRuns && artifact) {
			artifactRuns.run(artifact.identifier, version.version, version.content);
		}
	});

	// A python cell's files are kept like any run's: uploaded to the
	// conversation's store and recorded on the message that emitted this
	// version, so they become file artifacts and survive a reload.
	//
	// Gating mirrors ChatMessage's `canPersist`: the owner's own
	// `/conversation/[id]` page, never a read-only view, or this same
	// panel reused elsewhere (`canPersistFiles` alone does not carry that route
	// check, since the panel has no per-message route prop to compute it from
	// upstream).
	let canPersistCellFiles = $derived(
		canPersistFiles && (page.route.id ?? "").startsWith("/conversation/[id]")
	);
	$effect(() => {
		const state = cellRunState;
		// Read every field the claim key and the request need up front,
		// unconditionally — including `version?.messageId`, which changes when
		// this version's message swaps from its client-minted id to the
		// server's own (see CodeBlock.svelte's persist effect for why an early
		// return must not skip this read: it would leave the id untracked, and
		// the effect would never re-fire once the swap actually happens).
		const canPersist = canPersistCellFiles;
		const cid = page.params?.id;
		const messageId = version?.messageId;
		if (!canPersist || !state || !cid || !cellRunKey || !messageId) return;
		if (state.status !== "done" && state.status !== "error") return;
		// The file listing lands after the outcome; wait for it, as CodeBlock
		// does, or this can claim and upload a partial list.
		if (!state.outputsCollected || !state.outputFiles?.length) return;
		const claimKey = `${messageId}|${cellRunKey}@${state.startedAt}`;
		const key = cellRunKey;
		const listed = state.outputFiles;
		noteLiveRunFiles(messageId, key, describeRunFiles(listed));
		if (!runFiles.claim(claimKey)) return;
		void (async () => {
			const files = await uploadAndDescribe(cid, listed);
			noteLiveRunFiles(version?.messageId ?? messageId, key, files);
			const update = await recordRunFiles({
				conversationId: cid,
				messageId,
				currentMessageId: () => version?.messageId,
				runKey: key,
				files,
			});
			if (update) {
				runFiles.add(version?.messageId ?? messageId, update);
			} else {
				runFiles.release(claimKey);
			}
		})();
	});

	// ----- actions -----
	let fullscreenOpen = $state(false);
	let fullscreenSupported = $derived(
		!!version &&
			version.complete &&
			version.type !== "markdown" &&
			version.type !== "code" &&
			version.type !== "table" &&
			version.type !== "slides"
	);

	/** A fetched image as a data: URL, or undefined when it is not a small image. */
	async function imageDataUrl(url: string): Promise<string | undefined> {
		const res = await fetch(url);
		if (!res.ok) return undefined;
		const blob = await res.blob();
		const type = blob.type || "";
		if (blob.size > 300_000 || !/^image\/(png|jpeg|webp|gif|svg\+xml)$/.test(type))
			return undefined;
		return await new Promise<string | undefined>((resolve) => {
			const reader = new FileReader();
			reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : undefined);
			reader.onerror = () => resolve(undefined);
			reader.readAsDataURL(blob);
		});
	}

	// Each logo is fetched once per panel: a deck rebuild or a PDF export reuses it
	const logoCache = new Map<string, Promise<string | undefined>>();
	const cachedLogo = (key: string, load: () => Promise<string | undefined>) => {
		let hit = logoCache.get(key);
		if (!hit) {
			hit = load().catch(() => undefined);
			logoCache.set(key, hit);
			// A failure is not remembered: the next build tries again
			void hit.then((v) => {
				if (v === undefined) logoCache.delete(key);
			});
		}
		return hit;
	};

	/**
	 * A logo named in a deck's front matter: an image in this chat (a file a
	 * run produced), read into a data: URL because the preview sandbox can
	 * load nothing else. Cached by the file's hash.
	 */
	function resolveLogo(name: string): Promise<string | undefined> {
		const found = fileRegistry.artifacts.get(name)?.versions.at(-1);
		if (!found || !conversationId || found.uploaded === false) return Promise.resolve(undefined);
		const url = `${base}/conversation/${conversationId}/code-execution/output/${found.sha256}`;
		return cachedLogo(`file:${found.sha256}`, () => imageDataUrl(url));
	}

	/** The organisation logo, from its own small endpoint rather than the page data. */
	function loadOrgLogo(): Promise<string | undefined> {
		return cachedLogo("org", () => imageDataUrl(`${base}/api/v3/slides/logo`));
	}

	function download() {
		if (!version) return;
		const blob = new Blob([exportContent ?? version.content], { type: "text/plain;charset=utf-8" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = artifactFileName(version);
		document.body.appendChild(a);
		a.click();
		a.remove();
		// Not at once: the browser reads the blob after the click returns, and a
		// revoke now can cut the saved file short.
		setTimeout(() => URL.revokeObjectURL(url), 60_000);
	}

	/** The nearest version that is not deleted in a direction, or `from` when there is none. */
	// An older version on show is one step into the pane: Back (the phone's too) returns to the current one.
	let viewingOlder = $derived(
		artifact
			? displayVersionNumber < totalVersions
			: fileArtifact
				? fileDisplayVersionNumber < fileTotalVersions
				: false
	);
	$effect(() => {
		if (!viewingOlder) return;
		const back = () => {
			if (sidePane.mayLeaveVersion()) sidePane.version = null;
		};
		sidePane.setViewBack(back);
		return () => sidePane.clearViewBack(back);
	});

	function stepVersion(versions: Array<{ deleted?: true }>, from: number, dir: 1 | -1): number {
		for (let n = from + dir; n >= 1 && n <= versions.length; n += dir) {
			if (!versions[n - 1]?.deleted) return n;
		}
		return from;
	}

	function gotoVersion(n: number) {
		if (!artifact) return;
		const clamped = Math.max(1, Math.min(n, totalVersions));
		sidePane.version = clamped >= totalVersions ? null : clamped;
	}

	function gotoFileVersion(n: number) {
		if (!fileArtifact) return;
		const clamped = Math.max(1, Math.min(n, fileTotalVersions));
		// Another version takes the place of the one shown: unsaved changes are asked about.
		if (!sidePane.mayLeaveVersion()) return;
		// Let go here: stepping up to the newest may leave `version` as it was (following it),
		// and then nothing else would.
		if (pdfDraft.held?.version.sha256 !== fileArtifact.versions[clamped - 1]?.sha256) {
			pdfDraft.held = null;
		}
		sidePane.version = clamped >= fileTotalVersions ? null : clamped;
	}

	function fileKindLabel(name: string): string {
		switch (filePreviewKindFor(name)) {
			case "pdf":
				return m["chat.file_kind.pdf"]();
			case "docx":
				return m["chat.file_kind.word"]();
			case "image":
				return m["chat.file_kind.image"]();
			case "text":
				return m["chat.file_kind.text"]();
			default: {
				// Office files (Word, spreadsheets, slides) by extension; "File" otherwise.
				const kind = fileKindOf(name);
				return kind === "word" || kind === "spreadsheet" || kind === "slides"
					? extensionKindLabel(name)
					: m["chat.file_kind.file"]();
			}
		}
	}

	const TYPE_LABELS: Record<ArtifactKind, () => string> = {
		html: m["chat.panel.type.html"],
		react: m["chat.panel.type.react"],
		svg: m["chat.panel.type.svg"],
		markdown: m["chat.panel.type.markdown"],
		mermaid: m["chat.panel.type.mermaid"],
		slides: m["chat.panel.type.slides"],
		table: m["chat.panel.type.table"],
		code: m["chat.panel.type.code"],
	};

	let conversationId = $derived(page.params?.id);
	// Share link… (ADR 0120): the owner's own chat, signed in, sharing on, a finished version.
	let shareOpen = $state(false);
	// A file an agent showed shares from its copy in Cerea, by the same dialog and route.
	let agentRef = $derived(
		agentShare && sidePane.identifier && (version || shownFileVersion)
			? agentShare(sidePane.identifier, version ? displayVersionNumber : shownFileNumber)
			: undefined
	);
	let canShareAgent = $derived(
		Boolean(agentRef) &&
			Boolean(page.data.user) &&
			(page.data as { artifactSharingEnabled?: boolean }).artifactSharingEnabled === true &&
			((version?.complete === true && !version.interrupted && !version.deleted) ||
				(Boolean(shownFileVersion) && !shownFileVersion?.deleted))
	);
	let canShare = $derived(
		canShareAgent ||
			(canPersistFiles &&
				(page.route.id ?? "").startsWith("/conversation/[id]") &&
				Boolean(page.data.user) &&
				(page.data as { artifactSharingEnabled?: boolean }).artifactSharingEnabled === true &&
				Boolean(conversationId) &&
				((version?.complete === true && !version.interrupted) || Boolean(shownFileVersion)))
	);
	// Delete older versions (C122): the owner's own chat, an artifact with more than one live version.
	let olderCount = $derived(
		fileVersion ? Math.max(0, fileLiveVersions - 1) : Math.max(0, liveVersions - 1)
	);
	let canDeleteOlder = $derived(
		(deleteOlder !== undefined ||
			(canPersistFiles &&
				(page.route.id ?? "").startsWith("/conversation/[id]") &&
				Boolean(conversationId))) &&
			Boolean(artifact ?? fileArtifact) &&
			olderCount > 0 &&
			!isStreamingVersion
	);
	let deleteOlderOpen = $state(false);
	let deleteOlderBusy = $state(false);
	let deleteOlderNote = $state<string | null>(null);

	// Native documents (C273): a Markdown artifact of the owner's own chat opens in an editor in
	// the pane. One editing session = one `user` version; the assistant's turn closes it and the
	// editor reopens on the result (`ArtifactEditor`).
	let editing = $state(false);
	let editorRef = $state<ReturnType<typeof ArtifactEditor>>();
	let editorSession = $state(0);
	let canEdit = $derived(
		canPersistFiles &&
			(page.route.id ?? "").startsWith("/conversation/[id]") &&
			Boolean(conversationId) &&
			version?.type === "markdown" &&
			version.complete &&
			!version.interrupted &&
			displayVersionNumber === totalVersions &&
			!version.deleted &&
			!fileVersion
	);
	// Tables (ADR 0136): the grid edits, this is the artifact-edit protocol around it: a heartbeat while
	// an editing session is open (so the assistant's turn can lock it out), one `user` version per
	// session, and the conversation fetched again when a turn from another window ends.
	let canEditTable = $derived(
		canPersistFiles &&
			(page.route.id ?? "").startsWith("/conversation/[id]") &&
			Boolean(conversationId) &&
			version?.type === "table" &&
			version.complete &&
			!version.interrupted &&
			displayVersionNumber === totalVersions &&
			!version.deleted &&
			!fileVersion
	);
	// A file an agent showed (ADR 0150 item 4): the same editors, written back to the computer. The
	// hooks say whether the version open may be edited (the newest copy, the machine allowing writes).
	let agentEditKind = $derived(
		agentEdit &&
			version &&
			!fileVersion &&
			version.complete &&
			!version.interrupted &&
			!version.deleted
			? agentEdit.canEdit(version.identifier, displayVersionNumber)
			: null
	);
	let canEditAgentDoc = $derived(agentEditKind === "markdown" && version?.type === "markdown");
	let canEditAgentTable = $derived(agentEditKind === "csv" && version?.type === "table");
	/** Why the last write to the computer was refused, until the next try or another file. */
	let agentEditFailure = $state<EditFailure | null>(null);
	let agentReloads = $state(0);
	/**
	 * The editing session of a file an agent showed, from the moment its editor or grid opens to the
	 * moment it closes. `base` is the copy the edit is of, taken then and never again: a copy that
	 * arrives while the user types is a conflict at the write, not a base to overwrite. After each save
	 * it is the version that save answered, for the session's next one. The session also keeps the
	 * editor where it is when the copy it started from stops being the newest (it is the user's draft).
	 */
	let agentSession = $state<{ kind: "markdown" | "csv"; base: string } | null>(null);
	/** A shown file with nothing to preview: a note takes the body's place, with none of its buttons. */
	let presentedUnread = $derived(
		(version?.presented?.state === "error" || version?.presented?.state === "offline") &&
			!agentSession
	);
	let agentTableOn = $derived(canEditAgentTable || agentSession?.kind === "csv");
	let gridRef = $state<ReturnType<typeof TableGrid>>();
	function beginAgentSession(kind: "markdown" | "csv"): boolean {
		if (!agentEdit || !version) return false;
		const base = agentEdit.baseVersion(version.identifier, displayVersionNumber);
		if (!base) return false;
		agentSession = { kind, base };
		return true;
	}
	function agentGridEditing(on: boolean) {
		if (on) {
			if (agentSession?.kind !== "csv") beginAgentSession("csv");
		} else if (agentSession?.kind === "csv") agentSession = null;
	}
	async function saveToComputer(content: string, session: string) {
		if (!agentEdit || !version || !agentSession) throw new AgentEditRefused("failed");
		agentEditFailure = null;
		try {
			agentSession.base = await agentEdit.save(
				version.identifier,
				content,
				session,
				agentSession.base
			);
		} catch (err) {
			agentEditFailure = err instanceof AgentEditRefused ? err.reason : "failed";
			throw err;
		}
	}
	/** An editor or grid of a file on the computer holds changes that were not written. */
	function agentEditDirty(): boolean {
		if (!agentEdit || !agentSession) return false;
		return (agentSession.kind === "markdown" ? editorRef : gridRef)?.hasUnsaved() === true;
	}
	const leaveText = () => confirm(m["code.files.edit.leave_confirm"]());
	async function showCurrentFile() {
		if (!agentEdit || !version) return;
		// The draft is the only copy of what the user typed: dropping it is their call.
		if (agentEditDirty() && !leaveText()) return;
		editing = false;
		agentSession = null;
		// A grid still holding the draft of a file that moved on starts over on the current one.
		agentReloads += 1;
		await agentEdit.reload(version.identifier);
		agentEditFailure = null;
		sidePane.version = null;
	}
	// Leaving with unsaved changes asks first: showing another artifact or view, closing the pane
	// (the side pane asks the guard) and navigating inside the app (below). Nothing is saved behind
	// the user's back; a reload or a closed tab gets the browser's own question.
	$effect(() => {
		if (!agentEdit) return;
		const guard = { dirty: agentEditDirty, confirm: leaveText };
		sidePane.artifactEditGuard = guard;
		return () => {
			if (sidePane.artifactEditGuard === guard) sidePane.artifactEditGuard = null;
		};
	});
	beforeNavigate((navigation) => {
		if (navigation.shallow && navigation.type === "goto") return;
		if (!agentEditDirty()) return;
		if (navigation.willUnload) {
			navigation.cancel();
			return;
		}
		if (!leaveText()) navigation.cancel();
	});
	$effect(() => {
		void sidePane.identifier;
		untrack(() => {
			agentEditFailure = null;
			agentSession = null;
		});
	});
	// The editor closed (Done, Cancel): its session is over.
	$effect(() => {
		if (!editing && agentSession?.kind === "markdown") untrack(() => (agentSession = null));
	});
	let tableLink = $state<ArtifactEditLink>();
	/** What the grid's editing session is of, taken as it opens (as `ArtifactEditor` does). */
	let tableOpened: { messageId: string; leafId?: string; baseVersion: number } | undefined;
	function tableEditing(on: boolean) {
		if (on) {
			if (!conversationId || !version) return;
			tableOpened = { messageId: version.messageId, leafId, baseVersion: totalVersions };
			tableLink?.stop();
			tableLink = new ArtifactEditLink(conversationId, version.identifier);
			tableLink.start();
		} else if (tableLink && !tableLink.locked) {
			tableLink.stop();
			tableLink = undefined;
		}
		// Locked: the link stays until the turn ends, so the release is seen (below).
	}
	async function saveTable(csv: string, session: string) {
		const link = tableLink;
		const opened = tableOpened;
		if (!link || !opened) throw new Error("no editing session");
		const edit = await link.save({
			...opened,
			content: csv,
			session,
			beforeAssistant: link.locked,
		});
		if (edit) clientArtifactEdits.add(opened.messageId, edit);
		if (link.locked) await link.ack();
	}
	// The assistant took the table: if the grid had nothing to save it says nothing, so acknowledge
	// after a moment; the turn is waiting for it.
	$effect(() => {
		const link = tableLink;
		if (!link?.locked) return;
		const timer = setTimeout(() => void link.ack(), 1200);
		return () => clearTimeout(timer);
	});
	$effect(() => {
		const link = tableLink;
		if (!link?.released) return;
		untrack(async () => {
			if (!loading) await refreshConversation();
			link.stop();
			if (tableLink === link) tableLink = undefined;
		});
	});
	// Another table, or none: the heartbeat goes with it.
	$effect(() => {
		void sidePane.identifier;
		untrack(() => {
			tableLink?.stop();
			tableLink = undefined;
		});
	});

	/** The assistant's turn ran in another window: fetch the conversation so this one has its answer. */
	async function refreshConversation() {
		for (const wait of [600, 1200, 1200]) {
			await paneHistory
				.holdThrough(() => safeInvalidate(UrlDependency.Conversation))
				.catch(() => undefined);
			await new Promise((resolve) => setTimeout(resolve, wait));
		}
	}
	function startEditing() {
		if (!(canEdit || canEditAgentDoc) || loading) return;
		agentEditFailure = null;
		if (canEditAgentDoc && !beginAgentSession("markdown")) return;
		sidePane.selectTab("preview");
		editorSession += 1;
		editing = true;
	}
	// Another document, or none: the editor goes with it (it saves what it holds as it leaves).
	$effect(() => {
		void sidePane.identifier;
		untrack(() => (editing = false));
	});

	async function confirmDeleteOlder() {
		const target = artifact ?? fileArtifact;
		const latest = target?.versions.at(-1);
		if (deleteOlder && target && latest) {
			deleteOlderBusy = true;
			try {
				const { deleted, keptShared } = await deleteOlder(
					artifact ? artifact.identifier : (fileArtifact?.name ?? "")
				);
				deleteOlderNote =
					keptShared > 0
						? m["chat.panel.delete_older_done"]({ deleted, kept: keptShared })
						: m["chat.panel.delete_older_done_plain"]({ deleted });
			} catch {
				deleteOlderNote = m["chat.panel.delete_older_failed"]();
			} finally {
				deleteOlderBusy = false;
				deleteOlderOpen = false;
			}
			return;
		}
		if (!target || !latest || !conversationId) return;
		deleteOlderBusy = true;
		try {
			const result = await deleteOlderVersions({
				conversationId,
				identifier: artifact ? artifact.identifier : (fileArtifact?.name ?? ""),
				// A hand edit of one branch counts from a message of its own, not the one it is stored on.
				leafMessageId: ("branchId" in latest ? latest.branchId : undefined) ?? latest.messageId,
			});
			prunedVersions.set(result.pruned);
			deleteOlderNote =
				result.keptShared > 0
					? m["chat.panel.delete_older_done"]({
							deleted: result.deleted,
							kept: result.keptShared,
						})
					: m["chat.panel.delete_older_done_plain"]({ deleted: result.deleted });
		} catch {
			deleteOlderNote = m["chat.panel.delete_older_failed"]();
		} finally {
			deleteOlderBusy = false;
			deleteOlderOpen = false;
		}
	}
	// A note about one artifact says nothing about the next one.
	$effect(() => {
		void sidePane.identifier;
		deleteOlderNote = null;
	});

	let fileDownloadUrl = $derived(
		shownFileVersion && fileUrlFor
			? fileUrlFor(shownFileVersion)
			: shownFileVersion && conversationId
				? `${base}/conversation/${conversationId}/code-execution/output/${shownFileVersion.sha256}`
				: undefined
	);
	// This tab's own copy of the file: what there is to download before (or without) the store.
	const keptFileBytes = () =>
		shownFileVersion ? cachedFileBytes(shownFileVersion.sha256) : undefined;
	let fileDownloadable = $derived(
		(fileDownloadUrl !== undefined && shownFileVersion?.uploaded !== false) ||
			keptFileBytes() !== undefined
	);
	function downloadKeptFile(event: MouseEvent, name: string) {
		const bytes = keptFileBytes();
		if (!bytes) return; // the link itself downloads it from the store
		event.preventDefault();
		triggerBrowserDownload(fileBaseName(name), bytes as Uint8Array<ArrayBuffer>);
	}

	const tabBase =
		"rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40";
	const tabActive = "bg-surface text-ink shadow-xs";
	const tabInactive = "text-ink-faint hover:text-ink";
	const codeFloatBtn =
		"btn rounded-md border border-line bg-raised p-1.5 text-xs backdrop-blur-xs hover:bg-hover hover:text-ink";

	let panelTitle = $derived(
		version?.title ??
			shownFileVersion?.name ??
			pendingDraft?.title ??
			pendingDraft?.identifier ??
			sidePane.identifier
	);
</script>

<svelte:window onmessage={onWindowMessage} />

<!-- Cancel and Done sit in the header's action row, left, so editing costs one row, not two. -->
{#snippet editButtons()}
	{@const ui = editorRef?.controls()}
	{#if editing && editorRef && !ui?.busy}
		<button
			type="button"
			class="btn rounded-md px-2.5 py-1 text-xs hover:bg-hover"
			data-testid="artifact-editor-cancel"
			onclick={() => editorRef?.cancel()}
		>
			{m["chat.panel.edit.cancel"]()}
		</button>
		<button
			type="button"
			class="btn rounded-md bg-gray-900 px-2.5 py-1 text-xs text-white hover:bg-hover disabled:opacity-50"
			data-testid="artifact-editor-done"
			disabled={!ui?.canFinish}
			onclick={() => void editorRef?.done()}
		>
			{m["chat.panel.edit.done"]()}
		</button>
	{/if}
{/snippet}

{#snippet panelContent(resizing: boolean)}
	<!-- header (z-10 so button tooltips aren't painted over by the body) -->
	<header
		class="@container relative z-20 flex h-12 flex-none items-center gap-2 border-b border-line px-3"
	>
		<PaneItemNav {items} />
		<div class="flex min-w-0 flex-1 items-center gap-2">
			{#if isStreamingVersion || pendingDraft || editingDraft}
				<LucideLoaderCircle class="flex-none animate-spin text-sm text-ink-faint" />
			{/if}
			<!-- On a phone the pane's own header carries the title, with Back and Close -->
			<h2
				class="line-clamp-2 text-sm leading-tight font-semibold break-words text-ink max-md:hidden"
				title={panelTitle}
			>
				{panelTitle}
			</h2>
			{#if editingDraft}
				<span class="flex-none rounded-sm bg-sunken px-1 py-px text-xs text-ink-faint">
					{m["chat.panel.editing"]({ title: editingDraft.title ?? sidePane.identifier ?? "" })}
				</span>
			{:else if pendingDraft}
				<span class="flex-none rounded-sm bg-sunken px-1 py-px text-xs text-ink-faint">
					{m["chat.panel.streaming"]()}
				</span>
			{:else if fileVersion && fileLiveVersions > 1}
				<span class="flex-none rounded-sm bg-sunken px-1 py-px font-mono text-xs text-ink-faint">
					{m["chat.panel.version"]({ number: shownFileNumber })}
				</span>
			{:else if liveVersions > 1}
				<span class="flex-none rounded-sm bg-sunken px-1 py-px font-mono text-xs text-ink-faint">
					{m["chat.panel.version"]({ number: displayVersionNumber })}
				</span>
				{#if version?.agentOn}
					<span
						class="flex-none rounded-sm bg-accent-subtle px-1 py-px text-xs text-accent"
						data-testid="version-author"
					>
						{m["code.present.author"]({ computer: version.agentOn })}
					</span>
				{:else if version?.author === "user"}
					<span
						class="flex-none rounded-sm bg-accent-subtle px-1 py-px text-xs text-accent"
						data-testid="version-author"
					>
						{#if version.beforeAssistant}
							<span class="max-md:hidden">{m["chat.panel.edit.before_assistant"]()}</span>
							<span class="md:hidden">{m["chat.panel.edit.before_assistant_short"]()}</span>
						{:else}
							{m["chat.panel.edit.your_edits"]()}
						{/if}
					</span>
				{/if}
			{/if}
			{#if !isDesktop.current}
				<div class="flex items-center gap-1">{@render editButtons()}</div>
			{/if}
		</div>

		{#if !shownFileVersion && !nativeDoc}
			<div class="flex flex-none items-center rounded-lg bg-sunken p-0.5">
				<button
					type="button"
					class="{tabBase} {effectiveTab === 'preview' ? tabActive : tabInactive}"
					disabled={!previewable || (previewStreaming && !isLivePreviewKind(previewSource?.kind))}
					onclick={() => sidePane.selectTab("preview")}
				>
					{m["chat.panel.tab_preview"]()}
				</button>
				<button
					type="button"
					class="{tabBase} {effectiveTab === 'code' ? tabActive : tabInactive}"
					onclick={() => sidePane.selectTab("code")}
				>
					{m["chat.panel.tab_code"]()}
				</button>
			</div>
		{/if}

		<div class="flex flex-none items-center gap-0.5 text-ink-faint">
			{#if isDesktop.current}
				<div class="mr-1 flex items-center gap-1">{@render editButtons()}</div>
			{/if}
			{#if (canEdit || canEditAgentDoc) && !editing}
				<button
					type="button"
					class="btn gap-1 rounded-md p-1.5 text-xs hover:bg-hover hover:text-ink disabled:opacity-40"
					title={m["chat.panel.edit.button"]()}
					data-testid="artifact-edit-button"
					disabled={loading}
					onclick={startEditing}
				>
					<LucidePencil />
					<span class="font-medium max-md:hidden">{m["chat.panel.edit.button"]()}</span>
				</button>
			{/if}
			{#if canShare}
				<button
					type="button"
					class="btn rounded-md p-1.5 text-xs hover:bg-hover hover:text-ink"
					title={m["share.panel.button"]()}
					aria-label={m["share.panel.button"]()}
					data-testid="share-link-button"
					onclick={() => (shareOpen = true)}
				>
					<LucideShare2 />
				</button>
			{/if}
			{#if version}
				<CopyToClipBoardBtn
					value={exportContent ?? version.content}
					classNames="btn rounded-md p-1.5 text-sm hover:bg-hover hover:text-ink focus:ring-0"
					iconClassNames="text-xs"
				/>
				<button
					type="button"
					class="btn rounded-md p-1.5 text-xs hover:bg-hover hover:text-ink"
					title={m["chat.panel.download_named"]({ name: artifactFileName(version) })}
					onclick={download}
				>
					<LucideDownload />
				</button>
				{#if canEdit && conversationId && version}
					<DocumentExportMenu
						{conversationId}
						identifier={version.identifier}
						version={displayVersionNumber}
						messageId={version.branchId ?? version.messageId}
						{loading}
					/>
				{/if}
				{#if fullscreenSupported}
					<button
						type="button"
						class="btn rounded-md p-1.5 text-xs hover:bg-hover hover:text-ink max-md:hidden"
						title={m["chat.panel.fullscreen"]()}
						onclick={() => (fullscreenOpen = true)}
					>
						<LucideMaximize2 />
					</button>
				{/if}
			{:else if shownFileVersion && fileDownloadable}
				{@const name = shownFileVersion.name}
				{@const ext = name.includes(".") ? (name.split(".").pop() ?? "").toUpperCase() : ""}
				{@const label = ext
					? ext === "PDF"
						? m["chat.panel.download_named"]({ name })
						: m["chat.panel.download_original"]({ ext })
					: m["chat.panel.download_named"]({ name })}
				<a
					href={fileDownloadUrl ?? "#"}
					download={name}
					onclick={(event) => downloadKeptFile(event, name)}
					class="btn gap-1 rounded-md p-1.5 text-xs hover:bg-hover hover:text-ink"
					title={label}
					aria-label={label}
					data-testid="download-original"
				>
					<LucideDownload />
					{#if ext}<span class="font-medium">{ext}</span>{/if}
				</a>
			{/if}
			<!-- close-large at text-base: the X glyph fills less of its viewBox than the
			     sibling icons, so it needs the bump to read as the same visual size;
			     p-1 keeps the button footprint identical to its p-1.5 text-xs siblings -->
			<button
				type="button"
				class="ml-0.5 btn rounded-md p-1 text-base hover:bg-hover hover:text-ink max-md:hidden"
				title={m["chat.panel.close"]()}
				onclick={() => sidePane.close()}
			>
				<LucideX />
			</button>
		</div>
	</header>

	<!-- An older version of a document or a table is read-only: the way to the current one is one tap. -->
	{#if artifact && version && viewingOlder && (version.type === "markdown" || version.type === "table")}
		<div
			class="flex flex-none items-center gap-2 border-b border-accent bg-accent-subtle px-3 py-1.5 text-xs text-accent"
			role="status"
			data-testid="newer-version-note"
		>
			<span class="min-w-0 truncate">{m["chat.panel.newer_version"]()}</span>
			<button
				type="button"
				class="flex-none font-medium underline"
				data-testid="open-newer-version"
				onclick={() => (sidePane.version = null)}
			>
				{m["chat.panel.newer_version_open"]()}
			</button>
		</div>
	{/if}

	<!-- A write to the computer that did not land: say why; after a conflict the way on is the current file -->
	{#if agentEditFailure && agentEdit}
		<div
			class="flex flex-none items-center gap-2 border-b border-warn bg-warn-subtle px-3 py-1.5 text-xs text-warn"
			role="alert"
			data-testid="agent-edit-failed"
			data-reason={agentEditFailure}
		>
			<span class="min-w-0 flex-1">{agentEditMessage(agentEditFailure)}</span>
			{#if agentEditFailure === "conflict" || agentEditFailure === "not_recorded"}
				<button
					type="button"
					class="flex-none font-medium underline"
					data-testid="agent-edit-reload"
					onclick={() => void showCurrentFile()}
				>
					{m["code.present.edit.reload"]()}
				</button>
			{/if}
		</div>
	{/if}

	<!-- A table the grid cannot write back unchanged is read-only here: say why Edit is missing -->
	{#if agentEdit && version && !fileVersion && version.type === "table" && agentEdit.editNote(version.identifier, displayVersionNumber) === "csv"}
		<p
			class="flex-none border-b border-line px-3 py-1.5 text-xs text-ink-muted"
			data-testid="agent-edit-note"
		>
			{m["code.present.edit.csv_note"]()}
		</p>
	{/if}

	<!-- body -->
	<div class="relative min-h-0 flex-1 bg-surface">
		<!-- A file the coding agent showed (/code): what the preview can't tell by itself -->
		<!-- In place of a preview of nothing; never over an edit under way. -->
		{#if presentedUnread}
			<p
				class="absolute inset-0 z-10 bg-surface p-4 text-sm text-ink-muted"
				data-testid="presented-unreadable"
			>
				{version?.presented?.state === "offline"
					? m["code.present.offline"]()
					: m["code.present.unreadable"]()}
			</p>
		{/if}
		{#if version?.presented && effectiveTab === "preview" && (version.presented.state === "changed" || version.presented.notKept || version.presented.notLoaded?.length)}
			<div class="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-col gap-1 p-2">
				{#if version.presented.state === "changed"}
					<p
						class="pointer-events-auto rounded-md bg-warn-subtle px-2.5 py-1.5 text-xs text-warn shadow-xs"
						data-testid="presented-changed"
					>
						{m["code.present.changed_note"]()}
					</p>
				{/if}
				{#if version.presented.notKept}
					<p
						class="pointer-events-auto rounded-md bg-sunken px-2.5 py-1.5 text-xs text-ink-muted shadow-xs"
						data-testid="presented-not-kept"
					>
						{m["code.present.not_kept"]()}
					</p>
				{/if}
				{#if version.presented.notLoaded?.length}
					<p
						class="pointer-events-auto rounded-md bg-sunken px-2.5 py-1.5 text-xs text-ink-muted shadow-xs"
						data-testid="presented-not-loaded"
					>
						{notLoadedLeft.more > 0
							? m["code.present.not_loaded_more"]({
									files: notLoadedLeft.files,
									count: notLoadedLeft.more,
								})
							: m["code.present.not_loaded"]({ files: notLoadedLeft.files })}
					</p>
				{/if}
			</div>
		{/if}
		{#snippet previewBody()}
			{#if previewedKind === "markdown" && previewedContent !== undefined && editing && version && agentSession?.kind === "markdown"}
				{#key editorSession}
					<ArtifactEditor
						bind:this={editorRef}
						identifier={version.identifier}
						content={version.content}
						onclose={() => (editing = false)}
						agentSave={(markdown, session) => saveToComputer(markdown, session)}
					/>
				{/key}
			{:else if previewedKind === "markdown" && previewedContent !== undefined && editing && version && conversationId}
				{#key editorSession}
					<ArtifactEditor
						bind:this={editorRef}
						{conversationId}
						identifier={version.identifier}
						messageId={version.messageId}
						{leafId}
						baseVersion={totalVersions}
						content={version.content}
						{loading}
						onclose={() => (editing = false)}
						onsaved={(messageId, edit) => clientArtifactEdits.add(messageId, edit)}
						onreopen={() => (editorSession += 1)}
						onrefresh={refreshConversation}
					/>
				{/key}
			{:else if previewedKind === "markdown" && previewedContent !== undefined}
				<div bind:this={previewScrollEl} class="scrollbar-custom h-full overflow-y-auto px-6 py-5">
					<div
						class="prose prose-sm max-w-none dark:prose-invert prose-headings:font-semibold prose-pre:bg-gray-800 dark:prose-pre:bg-gray-900"
					>
						<MarkdownRenderer
							diagrams
							content={conversationId
								? showFileRefs(previewedContent, base, conversationId)
								: previewedContent}
						/>
					</div>
				</div>
			{:else if previewedKind === "slides" && previewedContent !== undefined}
				<SlidesView
					content={previewedContent}
					org={(page.data as { slideDefaults?: OrgSlidePublic }).slideDefaults}
					{loadOrgLogo}
					{resolveLogo}
					{resizing}
				/>
			{:else if previewedKind === "table" && previewedContent !== undefined}
				<div bind:this={previewScrollEl} class="h-full overflow-hidden">
					{#key agentReloads}
						<TableGrid
							bind:this={gridRef}
							content={previewedContent}
							title={version?.title ?? ""}
							editDisabled={loading}
							onsave={canEditTable ? saveTable : agentTableOn ? saveToComputer : undefined}
							locked={tableLink?.locked ?? false}
							onediting={agentTableOn ? agentGridEditing : tableEditing}
							saveOnLeave={!agentTableOn}
						/>
					{/key}
				</div>
			{:else if srcdoc}
				<!-- Backing matches the panel theme so opening the preview doesn't flash
				     white in dark mode while the document paints its own background -->
				<iframe
					bind:this={iframeEl}
					title={m["chat.panel.file_preview"]()}
					class="h-full w-full bg-surface {resizing ? 'pointer-events-none' : ''}"
					sandbox={PREVIEW_SANDBOX}
					allow={PREVIEW_ALLOW}
					allowfullscreen
					referrerpolicy="no-referrer"
					onload={() => (previewLoaded = true)}
					{srcdoc}
				></iframe>
			{/if}
		{/snippet}

		<!-- One render site for the preview body, whatever its source: the draft →
		     version handover must stay in the same branch so the grid (sort, filter,
		     scroll) is not torn down and rebuilt when the turn ends. -->
		{#if effectiveTab === "preview" && ((!version && pendingDraft) || (version && !fileVersion))}
			{@render previewBody()}
		{:else if !version && pendingDraft}
			<div class="flex h-full flex-col">
				<div class="relative min-h-0 flex-1">
					<div
						class="prose h-full max-w-none text-smd dark:prose-invert prose-pre:my-0 prose-pre:h-full prose-pre:rounded-none"
					>
						<!-- Draft streams unhighlighted: the executed call's canonical
						     block gets the full highlight pass once it lands. -->
						<!-- eslint-disable svelte/no-at-html-tags -->
						<pre class="scrollbar-custom h-full overflow-auto border-0! px-5 py-4 font-mono"><code
								class="block">{@html escapeHTML(pendingDraft.content)}</code
							></pre>
					</div>
					<div
						class="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-linear-to-t from-page/90 to-transparent"
					></div>
				</div>
			</div>
		{:else if shownFileVersion}
			<FileArtifactView
				version={shownFileVersion}
				newer={newerFile}
				{conversationId}
				editable={canPersistFiles && fileIsLatest}
				ownFile={canPersistFiles}
				fileUrl={fileUrlFor?.(shownFileVersion)}
			/>
		{:else if !version}
			<div class="flex h-full items-center justify-center text-sm text-ink-faint">
				{#if writingDraft}
					{m["chat.panel.writing"]()}
				{:else}
					{m["chat.panel.no_file"]()}
				{/if}
			</div>
		{:else}
			<div class="flex h-full flex-col">
				<div class="relative min-h-0 flex-1">
					<!-- Same .prose pre styling as chat code blocks so the syntax theme matches
					     exactly in both modes; text-smd matches the chat prose root so the code
					     renders at the same size; border-0! since the panel provides its own frame -->
					<div
						class="prose h-full max-w-none text-smd dark:prose-invert prose-pre:my-0 prose-pre:h-full prose-pre:rounded-none"
					>
						<!-- eslint-disable svelte/no-at-html-tags -->
						<!-- The code element MUST be block-level: the scroll controller's
						     ResizeObserver watches it, and observers never fire for
						     non-replaced inline elements — with the default inline display
						     the streaming follow silently dies after the first pin. -->
						<pre
							bind:this={codeScrollEl}
							class="scrollbar-custom h-full overflow-auto border-0! px-5 py-4 font-mono {sidePane.codeWrap
								? 'wrap-break-word whitespace-pre-wrap'
								: ''} {showingDiff ? 'diff-view' : ''}"><code class="block"
								>{@html highlightedCode}</code
							></pre>
					</div>
					<!-- Floating so toggling them on/off never reflows the header tab switcher -->
					<div
						class="absolute top-2 right-3 z-10 flex items-center gap-1 {presentedUnread
							? 'invisible'
							: ''}"
					>
						{#if pythonCell && (page.data as { knowledgeEnabled?: boolean }).knowledgeEnabled !== false}
							<ExecutionFiles />
							<button
								type="button"
								class="{codeFloatBtn} text-ink-muted hover:text-ink"
								title={m["chat.panel.run_title"]()}
								aria-label={m["chat.panel.run_label"]()}
								disabled={isStreamingVersion || cellSpinner}
								onclick={runCell}
							>
								{#if cellSpinner}
									<LucideLoaderCircle class="animate-spin" />
								{:else}
									<LucidePlay class="fill-current" />
								{/if}
							</button>
						{/if}
						{#if canDiff}
							<button
								type="button"
								class="{codeFloatBtn} {sidePane.diffView ? 'text-ink-muted' : 'text-ink-faint'}"
								title={sidePane.diffView
									? m["chat.panel.diff_full"]()
									: m["chat.panel.diff_changes"]()}
								aria-pressed={sidePane.diffView}
								onclick={() => sidePane.toggleDiffView()}
							>
								<LucideDiff />
							</button>
						{/if}
						<button
							type="button"
							class="{codeFloatBtn} {sidePane.codeWrap ? 'text-ink-muted' : 'text-ink-faint'}"
							title={sidePane.codeWrap
								? m["chat.panel.wrap_disable"]()
								: m["chat.panel.wrap_enable"]()}
							aria-pressed={sidePane.codeWrap}
							onclick={() => sidePane.toggleCodeWrap()}
						>
							<LucideWrapText />
						</button>
					</div>
					{#if isStreamingVersion}
						<div
							class="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-linear-to-t from-page/90 to-transparent"
						></div>
					{/if}
				</div>
				{#if pythonCell}
					<MountedChips />
					{#if cellRunState}
						<!-- inPanel: a file card here must not offer to open the panel —
						     the panel is already showing this cell's code. -->
						<RunOutput state={cellRunState} class="mx-3 mb-2" inPanel />
					{/if}
				{/if}
			</div>
		{/if}
	</div>

	<!-- A type whose short label is its word ("PDF", "HTML") is named once, by the label. -->
	{#snippet footerType(
		icon: ReturnType<typeof artifactIcon>,
		tag: string | undefined,
		word: string
	)}
		{#if tag && tag.toLowerCase() === word.toLowerCase()}
			<TypeTile {icon} size="sm" />
			<span>{tag}</span>
		{:else}
			<TypeTile {icon} {tag} size="sm" />
			<span class="capitalize">{word}</span>
		{/if}
	{/snippet}

	<!-- footer -->
	<footer
		class="@container flex h-10 flex-none items-center justify-between gap-2 border-t border-line px-3 text-xs text-ink-faint"
	>
		<div class="flex items-center gap-1">
			{#if liveVersions > 1 && artifact}
				<button
					type="button"
					class="btn rounded-sm p-1 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
					disabled={stepVersion(artifact.versions, displayVersionNumber, -1) ===
						displayVersionNumber}
					title={m["chat.panel.previous_version"]()}
					onclick={() => gotoVersion(stepVersion(artifact.versions, displayVersionNumber, -1))}
				>
					<LucideChevronLeft />
				</button>
				<span class="whitespace-nowrap tabular-nums">
					{m["chat.panel.version_of"]({ number: displayVersionNumber, total: totalVersions })}
				</span>
				<button
					type="button"
					class="btn rounded-sm p-1 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
					disabled={stepVersion(artifact.versions, displayVersionNumber, 1) ===
						displayVersionNumber}
					title={m["chat.panel.next_version"]()}
					onclick={() => gotoVersion(stepVersion(artifact.versions, displayVersionNumber, 1))}
				>
					<LucideChevronRight />
				</button>
			{:else if fileVersion && fileLiveVersions > 1 && fileArtifact}
				<button
					type="button"
					class="btn rounded-sm p-1 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
					disabled={stepVersion(fileArtifact.versions, shownFileNumber, -1) === shownFileNumber}
					title={m["chat.panel.previous_version"]()}
					onclick={() => gotoFileVersion(stepVersion(fileArtifact.versions, shownFileNumber, -1))}
				>
					<LucideChevronLeft />
				</button>
				<span class="whitespace-nowrap tabular-nums">
					{m["chat.panel.version_of"]({
						number: shownFileNumber,
						total: fileTotalVersions,
					})}
				</span>
				<button
					type="button"
					class="btn rounded-sm p-1 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
					disabled={stepVersion(fileArtifact.versions, shownFileNumber, 1) === shownFileNumber}
					title={m["chat.panel.next_version"]()}
					onclick={() => gotoFileVersion(stepVersion(fileArtifact.versions, shownFileNumber, 1))}
				>
					<LucideChevronRight />
				</button>
			{:else if version}
				{@render footerType(
					artifactIcon(version.type),
					artifactTag(version.type),
					version.type === "code"
						? (version.language ?? m["chat.panel.type.code"]())
						: TYPE_LABELS[version.type]()
				)}
			{:else if shownFileVersion}
				{@render footerType(
					fileIcon(shownFileVersion.name),
					fileTag(shownFileVersion.name),
					fileKindLabel(shownFileVersion.name)
				)}
			{/if}
			{#if canDeleteOlder}
				<button
					type="button"
					class="btn flex items-center gap-1 rounded-sm p-1 hover:bg-hover"
					title={m["chat.panel.delete_older"]()}
					aria-label={m["chat.panel.delete_older"]()}
					data-testid="delete-older-versions"
					onclick={() => (deleteOlderOpen = true)}
				>
					<LucideTrash2 />
					<span class="hidden @sm:inline">{m["chat.panel.delete_older"]()}</span>
				</button>
			{/if}
		</div>

		<div class="flex min-w-0 items-center gap-2">
			{#if deleteOlderNote}
				<span class="truncate" role="status" data-testid="delete-older-note">{deleteOlderNote}</span
				>
			{:else if isStreamingVersion}
				<span class="router-shimmer whitespace-nowrap">
					{version?.presented
						? m["code.present.reading"]()
						: version?.op === "update"
							? m["chat.panel.applying"]()
							: m["chat.panel.generating"]()}
				</span>
			{:else if errors.length > 0 && onsend}
				<button
					type="button"
					class="btn flex items-center gap-1.5 rounded-full border border-danger/30 bg-danger-subtle px-2.5 py-0.5 text-danger hover:bg-danger-subtle disabled:cursor-not-allowed disabled:opacity-50"
					title={loading ? m["chat.panel.wait"]() : m["chat.panel.fix"]()}
					disabled={loading}
					onclick={askToFixErrors}
				>
					{m["chat.panel.problems"]({ count: errors.length })}
				</button>
			{:else if version?.failedPairs}
				<span class="truncate text-warn">
					{m["chat.panel.failed_pairs"]({ count: version.failedPairs })}
				</span>
			{:else if stats && effectiveTab === "code" && stats.added + stats.removed > 0}
				<button
					type="button"
					class="btn rounded-sm px-1.5 py-0.5 whitespace-nowrap tabular-nums hover:bg-hover"
					title={m["chat.panel.first_change"]()}
					onclick={() => codeScrollEl && scrollToFirstChange(codeScrollEl)}
				>
					<span class="text-ok">+{stats.added}</span>
					<span class="ml-0.5 text-danger">−{stats.removed}</span>
				</button>
			{/if}
			{#if !previewStreaming && screenshotSupported}
				<!-- Rightmost footer action, labeled with a plain word: the header
				     camera icon alone wasn't discoverable enough for the
				     screenshot-and-annotate feedback loop -->
				<button
					type="button"
					class="btn flex-none gap-1.5 rounded-md border border-line bg-raised px-2 py-0.5 font-medium text-ink-muted hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-60"
					title={m["chat.panel.annotate_title"]()}
					disabled={capturing}
					onclick={screenshotPreview}
				>
					{#if capturing}
						<LucideLoaderCircle class="animate-spin text-xs" />
					{:else}
						<LucideCamera class="text-xs" />
					{/if}
					{m["chat.panel.annotate"]()}
				</button>
			{/if}
		</div>
	</footer>
{/snippet}

<!-- A tool-mode draft of a new artifact has no registry entry until its call
     runs; it still mounts the pane, so the preview streams in while it is written. -->
{#if sidePane.open && sidePane.view === "artifact" && (artifact || fileArtifact || heldFile || pendingDraft || writingDraft)}
	<SidePane
		label={m["chat.panel.label"]()}
		mobileTitle={panelTitle ?? undefined}
		escapeDisabled={fullscreenOpen || loading || editing}
	>
		{#snippet children(resizing)}
			{@render panelContent(resizing)}
		{/snippet}
	</SidePane>
{/if}

{#if fullscreenOpen && version}
	<!-- The modal can't render a disabled state for its floating error button,
	     so streaming gates the handler entirely -->
	<HtmlPreviewModal
		html={version.previewContent ?? version.content}
		kind={version.type}
		onclose={() => (fullscreenOpen = false)}
		onsend={onsend && !loading ? sendFixRequest : undefined}
	/>
{/if}

{#if externalLinkUrl}
	<ExternalLinkModal url={externalLinkUrl} onclose={() => (externalLinkUrl = null)} />
{/if}

{#if deleteOlderOpen}
	<DeleteOlderVersionsModal
		count={olderCount}
		busy={deleteOlderBusy}
		onclose={() => (deleteOlderOpen = false)}
		onconfirm={confirmDeleteOlder}
	/>
{/if}

{#if shareOpen && canShare && (conversationId || agentRef)}
	<ShareArtifactDialog
		conversationId={agentRef ? undefined : conversationId}
		agent={agentRef}
		artifact={version
			? {
					kind: "text",
					identifier: version.identifier,
					title: version.title,
					type: version.type,
					version: version.version,
					// A hand edit can count only from further down than the answer it is stored on.
					messageId: version.branchId ?? version.messageId,
					latestMessageId:
						artifact?.versions.at(-1)?.branchId ?? artifact?.versions.at(-1)?.messageId,
					latestVersion: agentRef?.latest ?? totalVersions,
					content: version.content,
				}
			: shownFileVersion
				? {
						kind: "file",
						name: shownFileVersion.name,
						sha256: shownFileVersion.sha256,
						mime: shownFileVersion.name.includes(".")
							? (shownFileVersion.name.split(".").pop() ?? "").toUpperCase()
							: "file",
						size: shownFileVersion.size,
					}
				: { kind: "file", name: "", sha256: "", mime: "", size: 0 }}
		onclose={() => (shareOpen = false)}
	/>
{/if}

{#if pendingScreenshot}
	<ScreenshotAnnotationModal
		dataUrl={pendingScreenshot.dataUrl}
		onconfirm={attachScreenshot}
		onclose={() => (pendingScreenshot = null)}
	/>
{/if}

<style>
	/* Diff view: background-only tint bands behind changed lines, so the hljs
	   token colors stay intact; the changed segment of a replaced line gets a
	   stronger emphasis chip. Sign colors match the syntax theme greens/reds. */
	pre.diff-view :global(.diff-line) {
		display: inline-block;
		min-width: 100%;
		border-radius: 0.125rem;
	}
	pre.diff-view :global(.diff-add) {
		background: rgba(80, 161, 79, 0.09);
	}
	pre.diff-view :global(.diff-del) {
		background: rgba(228, 86, 73, 0.08);
	}
	pre.diff-view :global(.diff-add > .diff-sign) {
		color: #50a14f;
	}
	pre.diff-view :global(.diff-del > .diff-sign) {
		color: #e45649;
	}
	pre.diff-view :global(.diff-add .diff-emph) {
		background: rgba(80, 161, 79, 0.22);
		border-radius: 0.1875rem;
	}
	pre.diff-view :global(.diff-del .diff-emph) {
		background: rgba(228, 86, 73, 0.2);
		border-radius: 0.1875rem;
	}
	:global(.dark) pre.diff-view :global(.diff-add) {
		background: rgba(152, 195, 121, 0.1);
	}
	:global(.dark) pre.diff-view :global(.diff-del) {
		background: rgba(224, 108, 117, 0.1);
	}
	:global(.dark) pre.diff-view :global(.diff-add > .diff-sign) {
		color: #98c379;
	}
	:global(.dark) pre.diff-view :global(.diff-del > .diff-sign) {
		color: #e06c75;
	}
	:global(.dark) pre.diff-view :global(.diff-add .diff-emph) {
		background: rgba(152, 195, 121, 0.24);
	}
	:global(.dark) pre.diff-view :global(.diff-del .diff-emph) {
		background: rgba(224, 108, 117, 0.24);
	}
</style>
