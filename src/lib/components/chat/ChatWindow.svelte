<script lang="ts">
	import { ApiV3Error } from "#lib/utils/apiV3.ts";
	import { changeChat } from "#lib/utils/chatApi.ts";
	import { m } from "#lib/paraglide/messages.js";
	import type { ProviderRecovery } from "#lib/utils/providerCredit.ts";
	import { modelLabel, settingsModelId } from "#lib/utils/customModelEntries.ts";
	import type { Message } from "#lib/types/Message.ts";
	import { onDestroy, tick, untrack, setContext } from "svelte";
	import LucideArrowLeft from "~icons/lucide/arrow-left";

	import ArtifactPanel from "./ArtifactPanel.svelte";
	import PreviewPane from "./PreviewPane.svelte";
	import TrackioPane from "./TrackioPane.svelte";
	import DeliverablesPanel from "./DeliverablesPanel.svelte";
	import BackgroundTaskPane from "./BackgroundTaskPane.svelte";
	import SubAgentPane from "./SubAgentPane.svelte";
	import { collectSubAgents, SUBAGENT_TRANSCRIPTS } from "#lib/utils/subAgents.ts";
	import { collectArtifacts, splitArtifactSegments } from "#lib/utils/artifacts.ts";
	import { MessageUpdateType, type MessageArtifactDraftUpdate } from "#lib/types/MessageUpdate.ts";
	import { setArtifactsContext } from "#lib/utils/artifactsContext.ts";
	import { collectTrackioDashboards } from "#lib/utils/trackio.ts";
	import { trackioStatus } from "#lib/stores/trackioStatus.svelte.ts";
	import { collectFileArtifacts, withLiveRunFiles } from "#lib/utils/fileArtifacts.ts";
	import { setPdfAttachmentHost } from "#lib/utils/pdfAttachment.ts";
	import { prunedVersions } from "#lib/stores/prunedVersions.svelte.ts";
	import { clientArtifactEdits } from "#lib/stores/artifactEdits.svelte.ts";
	import { runFiles } from "#lib/stores/runFiles.svelte.ts";
	import { collectPaneItems } from "#lib/utils/paneItems.ts";
	import { collectAgentSessions } from "#lib/utils/agentSessions.ts";
	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import { DESKTOP_MEDIA_QUERY } from "#lib/utils/isDesktop.svelte.ts";

	import IconMic from "~icons/lucide/mic";
	import LucideLoaderCircle from "~icons/lucide/loader-circle";

	import ChatInput from "./ChatInput.svelte";
	import AskQuestion from "./AskQuestion.svelte";
	import LucideX from "~icons/lucide/x";
	import { firstQuestionFor } from "#lib/stores/pendingQuestion.ts";
	import { shouldShowPendingPlaceholder } from "#lib/utils/pendingPlaceholder.ts";
	import VoiceRecorder from "./VoiceRecorder.svelte";
	import {
		insertTranscript,
		recordingAnchor,
		transcribeRecording,
	} from "#lib/utils/transcribeRecording.ts";
	import type { DictationAnchor } from "#lib/utils/dictation.ts";
	import { DictationWriter } from "#lib/utils/liveDictation.ts";
	import StopGeneratingBtn from "../StopGeneratingBtn.svelte";
	import SendSplitButton from "./SendSplitButton.svelte";
	import QueuedMessages from "../code/QueuedMessages.svelte";
	import type { WaitingItem } from "#lib/utils/waitingMessages.svelte.ts";
	import type { Model } from "#lib/types/Model.ts";
	import FileDropzone from "./FileDropzone.svelte";
	import { base } from "#lib/utils/base.ts";
	import ChatMessageColumn from "./ChatMessageColumn.svelte";
	import ArtifactEditCard from "./ArtifactEditCard.svelte";
	import { userEditPlacements } from "#lib/utils/userEditCards.ts";
	import ModelEffortPicker from "./ModelEffortPicker.svelte";
	import {
		chatEffort,
		readRecent,
		withRecent,
		RECENT_MODELS_KEY,
	} from "#lib/utils/modelEffortPicker.ts";
	import { browser } from "$app/env";
	import SystemPromptModal from "../SystemPromptModal.svelte";
	import ChatIntroduction from "./ChatIntroduction.svelte";
	import ChatStarters from "./ChatStarters.svelte";
	import ComposerFileChips from "./ComposerFileChips.svelte";
	import AgentNeedsLine from "./AgentNeedsLine.svelte";
	import AgentSessionPane from "./AgentSessionPane.svelte";
	import { claimSessions } from "#lib/stores/codeNeedsYou.svelte.ts";
	import { setAgentSessionChat } from "#lib/utils/agentSessionChat.ts";
	import type { MessageAgentSessionUpdate } from "#lib/types/MessageUpdate.ts";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
	import { useCodeDevicePoll } from "#lib/stores/codeDeviceList.svelte.ts";
	import { agentSessionsOf } from "#lib/utils/agentSessionsOf.ts";
	import { FileDrag } from "#lib/utils/fileDrag.svelte.ts";
	import { pastedAttachments } from "#lib/utils/composerFiles.ts";
	import { chatDraftKey } from "#lib/utils/composerDraft.ts";
	import { setAppMessageSink, createSuggestionGate } from "#lib/utils/appMessageDraft.ts";
	import AppSuggestionChip from "./AppSuggestionChip.svelte";
	import { useSettingsStore } from "#lib/stores/settings.ts";
	import { modelToolsOn, setChatToolsOn } from "#lib/utils/execution/modelTools.ts";
	import { error } from "#lib/stores/errors.ts";
	import ModelSwitch from "./ModelSwitch.svelte";
	import ModelPicker from "./ModelPicker.svelte";
	import {
		exportConversation as exportConversationStore,
		type ExportConversationOptions,
	} from "#lib/stores/exportConversation.ts";
	import { exportConversationToJson } from "#lib/utils/exportConversationJson.ts";
	import LucidePanelRight from "~icons/lucide/panel-right";
	import {
		downloadMarkdown,
		downloadText,
		exportConversationToMarkdown,
		exportFilename,
	} from "#lib/utils/exportConversationMarkdown.ts";
	import FeatureAnnouncementToast from "../FeatureAnnouncementToast.svelte";
	import { getActiveAnnouncement } from "#lib/utils/featureAnnouncements.ts";
	import { usePublicConfig } from "#lib/utils/PublicConfig.svelte.ts";
	import { pendingComposerPayload } from "#lib/stores/pendingComposerPayload.ts";
	import { fileMatchesAllowlist, mimeMatchesAllowlist } from "#lib/utils/mimeMatch.ts";
	import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
	import { MediaQuery } from "svelte/reactivity";

	import { isVirtualKeyboard } from "#lib/utils/isVirtualKeyboard.ts";
	import { requireAuthUser } from "#lib/utils/auth.ts";
	import { tap, error as hapticError } from "#lib/utils/haptics.ts";
	import { page } from "$app/state";
	import { safeInvalidate } from "#lib/utils/safeInvalidate.ts";
	import { learnedEfforts } from "#lib/stores/learnedEfforts.ts";
	import {
		isReasoningEffort,
		menuEfforts,
		nearestEffort,
		type ReasoningEffort,
	} from "#lib/utils/reasoningEfforts.ts";
	import { UrlDependency } from "#lib/types/UrlDependency.ts";

	// Only this conversation's question; the store outlives a navigation by a tick.
	let questionStore = $derived(firstQuestionFor(page.params.id));
	let askQuestion = $derived($questionStore);

	interface Props {
		messages?: Message[];
		messagesAlternatives?: Message["id"][][];
		loading?: boolean;
		pending?: boolean;
		resuming?: boolean;
		currentModel: Model;
		models: Model[];
		preprompt?: string | undefined;
		files?: File[];
		onmessage?: (content: string, opts?: { dictated?: boolean }) => void;
		onstop?: () => void;
		/**
		 * Sends a message while the reply runs: it waits for the reply to end. Without it, the
		 * composer waits instead.
		 */
		onqueue?: (content: string, opts?: { dictated?: boolean }) => void;
		/** Stops the reply, then sends this at once. */
		onstopandsend?: (content: string, opts?: { dictated?: boolean }) => void;
		/** The messages waiting for the reply to end. */
		waiting?: WaitingItem[];
		onwaitingedit?: (id: string) => void;
		onwaitingcancel?: (id: string) => void;
		/** A send is still taking the box's files: nothing more can wait behind it yet. */
		queueBlocked?: boolean;
		/** Some of the draft was spoken (see `Message.dictated`). */
		dictated?: boolean;
		onretry?: (payload: {
			id: Message["id"];
			content?: string;
			/** Keep the failed turn's partial output and ask the model to go on. */
			continueFromPartial?: boolean;
		}) => void;
		onshowAlternateMsg?: (payload: { id: Message["id"] }) => void;
		draft?: string;
		/** The chat was deleted elsewhere: nothing more can be sent, edited or retried. */
		deleted?: boolean;
		/**
		 * A fresh send's text, set by the page when the send fails: the
		 * optimistic message sits in the thread with a retry, and the text
		 * comes back here so it can be edited rather than retyped. Bound,
		 * consumed once, then cleared — never left set.
		 */
		sendFailedText?: string | null;
		/**
		 * The server's message when a send was refused with 410 (the chat's
		 * model is gone: a revoked BYOK key, or a model removed from the
		 * deployment). Shown above the composer with a way to pick another
		 * model; cleared by the page on the next send. Bound.
		 */
		modelGoneMessage?: string | null;
		/**
		 * The model id the chat was saved with. When it is no longer in `models`
		 * the chat quietly runs on `currentModel` (the default); a one-off notice
		 * says so, once per chat.
		 */
		chatModelId?: string;
		/** Knowledge bases attached to THIS conversation; bound through to the composer. */
		knowledgeBases?: { id: string; name: string }[];
		/**
		 * Tool-approval policy override for THIS conversation (ADR 0075); bound
		 * through to the composer. `true` means gated calls (web_fetch, MCP
		 * tools) run without asking in this chat, overriding the user's
		 * setting in either direction.
		 */
		autoApproveTools?: boolean;
		/** This conversation's own thinking effort, when it has chosen one. */
		conversationEffort?: ReasoningEffort;
		/** Conversation title, used for the Markdown export heading and filename. */
		conversationTitle?: string;
		/** The project this chat belongs to and its name, when the viewer can still read it. */
		projectId?: string;
		projectName?: string;
	}

	let {
		messages = [],
		messagesAlternatives = [],
		loading = false,
		pending = false,
		resuming = false,
		currentModel,
		models,
		preprompt = undefined,
		files = $bindable([]),
		draft = $bindable(""),
		deleted = false,
		sendFailedText = $bindable<string | null>(null),
		modelGoneMessage = $bindable<string | null>(null),
		chatModelId,
		onmessage,
		onstop,
		onqueue,
		onstopandsend,
		waiting = [],
		onwaitingedit,
		onwaitingcancel,
		queueBlocked = false,
		dictated = $bindable(false),
		onretry,
		onshowAlternateMsg,
		knowledgeBases = $bindable([]),
		autoApproveTools = $bindable(false),
		conversationEffort,
		conversationTitle = "",
		projectId,
		projectName,
	}: Props = $props();

	// The chat's own model was removed: say so once, then stay quiet. Dismissal
	// is kept per chat on this device.
	const retiredKey = (id: string | undefined) => `cerea:model-retired-seen:${id}`;
	let retiredDismissed = $state(false);
	let retiredNoticeFor = $state<string | undefined>(undefined);
	$effect(() => {
		const id = page.params.id;
		if (retiredNoticeFor === id) return;
		retiredNoticeFor = id;
		try {
			retiredDismissed = browser && localStorage.getItem(retiredKey(id)) === "1";
		} catch {
			retiredDismissed = false;
		}
	});
	let modelRetired = $derived(
		!!chatModelId && !models.some((model) => model.id === chatModelId) && !retiredDismissed
	);
	function dismissRetired() {
		retiredDismissed = true;
		try {
			localStorage.setItem(retiredKey(page.params.id), "1");
		} catch {
			// Private window: the notice just comes back next visit.
		}
	}

	let isReadOnly = $derived(!models.some((model) => model.id === currentModel.id));
	/** A message typed while the reply runs can wait for it. */
	let canQueue = $derived(!!onqueue && loading && !isReadOnly && !queueBlocked);
	/** A reply runs and nothing can be sent meanwhile. */
	let busy = $derived(loading && !canQueue);

	// Unsent-text persistence for the composer below: one draft per
	// conversation (`home` before one exists), kept on this device only.
	// Switching conversations swaps the draft rather than carrying it over.
	let draftKey = $derived(chatDraftKey(page.params.id));

	// A message an MCP App page proposes is a suggestion above the composer (ADR 0132): it
	// never writes into the draft and never takes the focus. Insert is the user's click.
	let appSuggestion = $state<{ text: string; from: string } | null>(null);
	const suggestionAllowed = createSuggestionGate();
	setAppMessageSink((text, from) => {
		if (!suggestionAllowed()) return false;
		appSuggestion = { text, from };
		return true;
	});
	async function insertSuggestion() {
		if (!appSuggestion) return;
		const text = appSuggestion.text;
		appSuggestion = null;
		draft = draft.trim() ? `${draft.replace(/\s+$/, "")}\n\n${text}` : text;
		await tick();
		document.querySelector<HTMLTextAreaElement>("textarea[data-testid='chat-input']")?.focus();
	}

	/** The per-conversation model picker. Not the workspace's Models tab,
	    which is the management surface and sets the default. */
	let pickerOpen = $state(false);

	const publicConfig = usePublicConfig();
	let canExport = $derived(
		Boolean(page.params?.id) && page.route.id?.startsWith("/conversation/") && messages.length > 0
	);

	// Per-conversation Markdown export, serialized client-side from the
	// visible branch already in the page (content + reasoning are loaded),
	// then downloaded via a blob-URL anchor. Disabled mid-generation so the
	// file always matches the settled transcript, never a partial stream.
	function exportConversation(options?: ExportConversationOptions) {
		const id = page.params.id ?? "";
		const input = {
			title: conversationTitle,
			conversationId: id,
			messages,
			model: modelLabel(currentModel),
			includeToolCalls: options?.includeToolCalls ?? true,
		};
		if (options?.format === "json") {
			downloadText(
				exportFilename(conversationTitle, id, "json"),
				exportConversationToJson(input),
				"application/json;charset=utf-8"
			);
			return;
		}
		downloadMarkdown(exportFilename(conversationTitle, id), exportConversationToMarkdown(input));
	}

	// Mirrored into the store so MobileNav (mounted in the root layout, outside
	// this component's tree) can render its own export button off the same
	// state, rather than duplicating the canExport derivation.
	$effect(() => {
		exportConversationStore.set({
			canExport: Boolean(canExport),
			loading,
			run: exportConversation,
		});
	});

	// Feature announcement toast: home screen only, gone as soon as a chat starts.
	let featureAnnouncement = $derived(
		getActiveAnnouncement(publicConfig.PUBLIC_FEATURE_ANNOUNCEMENTS)
	);
	// The sessions this conversation started or prompted: each one's newest card answers
	// its asks, a thin line above the composer says one is waiting, and the app-wide
	// Needs-you bar leaves them out. Only with /code on and a fresh sign-in.
	let agentSessions = $derived(agentSessionsOf(messages));
	let pinAsks = $derived(
		page.data.codeAgentsEnabled === true &&
			codeReauth.checked &&
			!codeReauth.required &&
			agentSessions.length > 0
	);
	$effect(() => {
		if (pinAsks) return useCodeDevicePoll();
	});
	// Claimed while this chat is on screen, so no ask shows live buttons twice.
	$effect(() => {
		if (pinAsks) return claimSessions(agentSessions);
	});
	// The newest card of each session, the one that carries the buttons.
	let latestSessionCards = $derived.by(() => {
		const latest = new Map<string, MessageAgentSessionUpdate>();
		for (const message of messages) {
			for (const update of message.updates ?? []) {
				if (update.type === MessageUpdateType.AgentSession) {
					latest.set(`${update.deviceId}:${update.sessionId}`, update);
				}
			}
		}
		return latest;
	});
	setAgentSessionChat({
		isLatest: (update) =>
			latestSessionCards.get(`${update.deviceId}:${update.sessionId}`) === update,
	});
	let showFeatureAnnouncement = $derived(page.route.id === "/" && !messages.length && !loading);

	// Artifacts: fold <artifact> operations from the visible message path into a
	// versioned registry, shared with the inline cards and the side panel.
	// Only the message currently receiving tokens can have a streaming artifact;
	// unclosed tags anywhere else are interrupted generations, not live ones.
	let artifactRegistry = $derived(
		collectArtifacts(
			clientArtifactEdits.merge(messages),
			loading ? messages.at(-1)?.id : undefined,
			prunedVersions.all
		)
	);

	// The user's own edits of documents and tables, as cards on their side of the chat, each right
	// after what existed when it was made.
	let userEditCards = $derived(userEditPlacements(clientArtifactEdits.merge(messages)));

	// On a phone the panel is a fullscreen overlay that covers the chat, so a
	// new version never opens it: the card updates and a tap opens it.
	const autoOpenAllowed = () =>
		typeof window === "undefined" || window.matchMedia(DESKTOP_MEDIA_QUERY).matches;

	// Auto-open the panel when a new artifact version starts streaming in
	// (once per version, so closing it mid-stream sticks). Desktop only.
	$effect(() => {
		const streaming = artifactRegistry.streaming;
		if (!streaming || !loading) return;
		sidePane.maybeAutoOpen(streaming.identifier, streaming.version, autoOpenAllowed());
	});

	// Live `artifact`-tool drafts (tool mode): the latest draft per tool call
	// from the message currently receiving tokens. Shown in the panel as a
	// streaming block until the executed call's canonical block replaces it. A
	// draft is dropped once the live message already carries a closed block
	// for its identifier — the final arrived and the draft is stale.
	let artifactDrafts = $derived.by(() => {
		if (!loading) return [] as MessageArtifactDraftUpdate[];
		const live = messages.at(-1);
		if (!live) return [] as MessageArtifactDraftUpdate[];
		const byCall = new Map<string, MessageArtifactDraftUpdate>();
		for (const u of live.updates ?? []) {
			if (u.type === MessageUpdateType.ArtifactDraft) byCall.set(u.toolCallId, u);
		}
		if (byCall.size === 0) return [] as MessageArtifactDraftUpdate[];
		const closed = new Set<string>();
		for (const segment of splitArtifactSegments(live.content ?? "")) {
			if (segment.type === "artifact" && segment.op.closed) closed.add(segment.op.identifier);
		}
		return [...byCall.values()].filter((d) => !d.identifier || !closed.has(d.identifier));
	});

	// Auto-open the panel for a draft too, so a streamed-arguments preview is
	// visible before the call completes.
	$effect(() => {
		if (!loading) return;
		for (const draft of artifactDrafts) {
			if (!draft.identifier) continue;
			const known = artifactRegistry.artifacts.get(draft.identifier)?.versions.length ?? 0;
			sidePane.maybeAutoOpen(draft.identifier, known + 1, autoOpenAllowed());
		}
	});

	// Trackio dashboards a training run printed into its job logs, read back out
	// of the tool results on the messages. Derived like the artifact registry, so
	// reopening the conversation finds the same dashboards.
	let trackioDashboards = $derived(collectTrackioDashboards(messages));

	// File artifacts: every persisted run output — tool runs, code blocks,
	// artifact cells — folded into versioned entries by filename. Derived from
	// the same messages (the loader serves stored block and cell files on
	// them), plus the records this tab made since it loaded, so a file becomes
	// an artifact as soon as its upload lands. Records the loader already
	// served are skipped, so a file is never a version twice.
	let fileRegistry = $derived(
		collectFileArtifacts(withLiveRunFiles(messages, runFiles.all), prunedVersions.all)
	);

	// An attached PDF can be edited in the user's own chat (ADR 0168).
	setPdfAttachmentHost({
		conversationId: () =>
			!isReadOnly && page.route.id === "/conversation/[id]" ? page.params.id : undefined,
		answerMessageId: () => messages.findLast((message) => message.from === "assistant")?.id,
		hasFile: (name) => fileRegistry.artifacts.has(name),
	});

	// One ordered list of everything the pane can show, so its next/previous walks
	// artifacts and dashboards together instead of each view navigating only its
	// own kind.
	let chatAgentSessions = $derived(collectAgentSessions(messages));
	let chatSubAgents = $derived(collectSubAgents(messages, loading));
	// This is the owner's own chat (nobody else can load it), so its cards offer the transcript.
	setContext(SUBAGENT_TRANSCRIPTS, true);
	let paneItems = $derived(
		collectPaneItems(messages, artifactRegistry, trackioDashboards, fileRegistry)
	);

	let pastedLongContent = $state(false);

	// Voice recording state
	let isRecording = $state(false);
	let isTranscribing = $state(false);
	let transcriptionEnabled = $derived(
		!!(page.data as { transcriptionEnabled?: boolean }).transcriptionEnabled
	);

	const handleSubmit = () => {
		// Never while the microphone is live: the words are still arriving.
		if (deleted || requireAuthUser() || (!draft && !files.length) || isTranscribing || isRecording)
			return;
		if (loading) {
			if (canQueue) deliver(onqueue);
			return;
		}
		column?.notifySend();
		deliver(onmessage);
	};

	function deliver(to: Props["onmessage"]) {
		tap();
		lastSentDictated = dictated;
		const text = draft;
		const opts = dictated ? { dictated: true } : undefined;
		// Emptied first: a callback that cannot take the message puts it back.
		draft = "";
		dictated = false;
		to?.(text, opts);
	}

	function handleStopAndSend() {
		if (deleted || requireAuthUser() || (!draft && !files.length) || isTranscribing || isRecording)
			return;
		column?.notifySend();
		deliver(onstopandsend);
	}

	// Some of the draft was spoken (a model transcript or the browser's dictation):
	// the message goes out marked. Kept when the text is edited; typing alone never
	// sets it; an emptied box starts over.
	let lastSentDictated = false;
	$effect(() => {
		if (!draft) dictated = false;
	});

	// A fresh send the server never accepted (rejected before the reply
	// stream opened, or failed before it could be sent) puts its text back in
	// the box: the page sets sendFailedText there. Retries never set it, nor
	// does a send whose reply stream broke after the server accepted it —
	// that content already lives in the thread. Consumed once: if the person
	// typed something new in the meantime, that newer text wins and the
	// failed one stays retrievable from the thread's retry.
	$effect(() => {
		if (!sendFailedText) return;
		if (!draft) {
			draft = sendFailedText;
			dictated = lastSentDictated;
		}
		sendFailedText = null;
	});

	// Switching model answers the notice: it is about the model that is gone.
	let modelGoneFor: string | null = null;
	$effect(() => {
		const id = currentModel.id;
		if (modelGoneFor !== null && modelGoneFor !== id) modelGoneMessage = null;
		modelGoneFor = modelGoneMessage ? id : null;
	});

	const drag = new FileDrag();

	const onPaste = (e: ClipboardEvent) => {
		const pasted = pastedAttachments(e.clipboardData, {
			mimeTypes: activeMimeTypes,
			directPaste: $settings.directPaste,
		});
		if (pasted.preventDefault) e.preventDefault();
		if (pasted.longText) {
			pastedLongContent = true;
			setTimeout(() => {
				pastedLongContent = false;
			}, 1000);
		}
		if (pasted.files.length) files = [...files, ...pasted.files];
	};

	let lastMessage = $derived(browser && (messages.at(-1) as Message));
	let showPendingPlaceholder = $derived(
		shouldShowPendingPlaceholder({ pending, resuming, lastMessage: lastMessage || undefined })
	);
	let streamingAssistantMessage = $derived(
		(() => {
			for (let i = messages.length - 1; i >= 0; i -= 1) {
				const candidate = messages[i];
				if (candidate.from === "assistant") {
					return candidate;
				}
			}
			return undefined;
		})()
	);

	let lastIsError = $derived(
		!loading &&
			(streamingAssistantMessage?.updates?.findIndex(
				(u) => u.type === "status" && u.status === "error"
			) ?? -1) !== -1
	);

	const narrowViewport = new MediaQuery("(max-width: 639px)");
	// The starter chips sit above the composer of an empty chat on a desktop (an administrator's
	// switch, off by default; never on a phone) and go once the conversation starts.
	const showStarters = $derived(
		(page.data as { starterSuggestionsEnabled?: boolean }).starterSuggestionsEnabled === true &&
			!narrowViewport.current &&
			messages.length === 0 &&
			!pending &&
			!loading &&
			!isReadOnly
	);

	// A starter chip on the empty chat: a complete question is sent, a beginning
	// ("Help me plan ") goes into the composer, which takes the focus.
	async function pickStarter(text: string, send: boolean) {
		if (send) {
			sendFixRequest(text);
			return;
		}
		draft = text;
		await tick();
		const box = document.querySelector<HTMLTextAreaElement>("textarea[data-testid='chat-input']");
		box?.focus();
		box?.setSelectionRange(text.length, text.length);
	}

	// Preview "ask to fix" buttons (artifact panel footer, fullscreen preview
	// modals) send their message directly instead of prefilling the composer.
	// Bypasses the draft on purpose: a half-typed message must survive the click.
	let canSendFix = $derived(!isReadOnly && !deleted && !lastIsError);
	function sendFixRequest(text: string): boolean {
		if (deleted || requireAuthUser() || loading) return false;
		tap();
		column?.notifySend();
		// Queued attachments belong to the user's next message, not to this
		// machine-composed one. The send handler snapshots the bound `files`
		// synchronously before its first await, so emptying around the call is
		// enough to keep them out of the request — and it skips clearing them
		// post-send when it consumed none (see writeMessage), so the restored
		// queue survives.
		const queuedFiles = files;
		files = [];
		try {
			onmessage?.(text);
		} finally {
			files = queuedFiles;
		}
		return true;
	}

	// Set after every $derived it reads. The server compiler emits a derived
	// read inside a getter as `return`, a pure-call annotation comment, a
	// newline and the call when the derived is declared further down, and the
	// newline after `return` is ASI: the getter returned undefined, so a reload
	// (SSR) of any conversation with run files 500'd in FileArtifactCard.
	// Never spell that annotation out in a comment here: the bundler reads it
	// in ANY comment and deletes the call that follows as side-effect free,
	// which removed this very call from the v0.18.2 build (no artifacts
	// context: plain file cards, unlinked artifacts). A test guards it.
	setArtifactsContext({
		get registry() {
			return artifactRegistry;
		},
		get fileRegistry() {
			return fileRegistry;
		},
		panel: sidePane,
		// Deep consumers (e.g. the code-block preview modal) can't render a
		// meaningful disabled state, so streaming also gates availability here;
		// the panel gets the handler as a prop and disables on `loading` itself.
		get requestFix() {
			return canSendFix && !loading ? sendFixRequest : undefined;
		},
	});

	onDestroy(() => {
		// A followed session belongs to this chat: leaving it closes the pane.
		if (sidePane.view === "agentSession") sidePane.reset();
		exportConversationStore.reset();
	});

	let column: ChatMessageColumn | undefined = $state();

	// Conversation switch also resets the artifact panel. This used to
	// piggyback on a first-message-id heuristic that misfired when the first
	// message was edited; the route param is the real signal.
	let prevConversationKey = page.params?.id;
	$effect(() => {
		const key = page.params?.id;
		if (key !== prevConversationKey) {
			prevConversationKey = key;
			sidePane.reset();
		}
	});

	// `?artifact=<identifier>` (the Artifacts tabs' links) opens that artifact in the
	// side pane once the conversation has it: a text artifact by its identifier, a
	// file by its name. Once per conversation and artifact, so closing the pane sticks.
	let deepLinked = "";
	$effect(() => {
		const wanted = page.url.searchParams.get("artifact");
		const conversation = page.params?.id;
		if (!wanted || !conversation) return;
		const key = `${conversation}:${wanted}`;
		if (key === deepLinked) return;
		if (!artifactRegistry.artifacts.has(wanted) && !fileRegistry.artifacts.has(wanted)) return;
		deepLinked = key;
		untrack(() => sidePane.openArtifact(wanted, null));
	});

	// Open the newest dashboard the first time it shows up: the point of the run
	// is watching it train. Once per URL, so the user can close it and read the
	// chat while the run continues.
	//
	// Declared after the conversation-switch effect: a conversation -> conversation
	// navigation can deliver the new messages and the new route param in one flush,
	// and effects run in declaration order. Above the reset, this would open the destination's
	// dashboard and record its key, then reset() would close the pane and clear
	// that key -- and nothing would re-run this, so the dashboard would never open.
	//
	// Gated like the other two auto-opens rather than firing on presence. `loading`
	// is what makes this "a run is happening now": without it, every hard load of
	// any conversation that ever trained something re-opens the pane, because
	// reset() clears the once-per-URL keys on each switch — framing a Space that
	// went to sleep months ago. Desktop-only: on mobile the pane is a fullscreen
	// overlay that would cover the chat.
	$effect(() => {
		const latest = trackioDashboards.at(-1);
		if (!latest || !loading) return;
		// A dashboard named before it exists (create_trackio) is not framable until
		// the run reaches trackio.init; opening it early frames a 404.
		if (latest.spaceId && trackioStatus.status(latest.url) !== "live") return;
		if (!window.matchMedia(DESKTOP_MEDIA_QUERY).matches) return;
		sidePane.maybeAutoOpenTrackio(latest.url, latest.label);
	});

	const settings = useSettingsStore();
	// Per-model settings are the base's: a custom model inherits every knob.
	let settingsKey = $derived(settingsModelId(currentModel));
	// Tells the messages below whether `execute_code` can be offered on this
	// conversation's model: their Python fences are only shown where it is.
	setChatToolsOn(() => modelToolsOn(currentModel, $settings.toolsOverrides));

	// Respect per‑model multimodal toggle from settings (force enable)
	let modelIsMultimodalOverride = $derived($settings.multimodalOverrides?.[settingsKey]);
	let modelIsMultimodal = $derived((modelIsMultimodalOverride ?? currentModel.multimodal) === true);

	// Always allow common text-like files; add images only when model is multimodal
	import {
		TEXT_MIME_ALLOWLIST,
		IMAGE_MIME_ALLOWLIST_DEFAULT,
		DOCUMENT_MIME_ALLOWLIST,
		AUDIO_MIME_ALLOWLIST,
	} from "#lib/constants/mime.ts";

	let activeMimeTypes = $derived(
		Array.from(
			new Set([
				...TEXT_MIME_ALLOWLIST,
				// Documents whatever the model is: it never sees the bytes, only
				// the text the gateway's extractor read out of them.
				...DOCUMENT_MIME_ALLOWLIST,
				// Audio when a transcription model is there for this user: the
				// model reads the transcript made at upload, never the sound.
				...((page.data as { audioAttachments?: boolean }).audioAttachments
					? AUDIO_MIME_ALLOWLIST
					: []),
				...(modelIsMultimodal
					? (currentModel.multimodalAcceptedMimetypes ?? [...IMAGE_MIME_ALLOWLIST_DEFAULT])
					: []),
			])
		)
	);
	let isFileUploadEnabled = $derived(activeMimeTypes.length > 0);
	let focused = $state(false);

	const convsStore = useConversationsStore();

	// ── The composer's model/effort pill (ModelEffortPicker) ──────────────
	let pickerModels = $derived(
		models
			.filter((m) => !m.unlisted)
			.map((m) => ({
				id: m.id,
				name: m.displayName ?? m.id,
				description: m.description,
				baseName: m.customBase?.displayName,
				byok: m.byok,
			}))
	);
	let recentIds = $state<string[]>([]);
	$effect(() => {
		recentIds = readRecent(globalThis.localStorage);
	});
	let modelThinks = $derived(
		$settings.reasoningOverrides?.[settingsKey] ?? currentModel.supportsReasoning ?? false
	);
	// The model's own levels (declared by the gateway catalogue, or learned from a
	// provider's refusal this session); the usual three when nobody knows.
	let effortLevels = $derived(
		modelThinks ? menuEfforts(currentModel.reasoningEfforts, $learnedEfforts[settingsKey]) : null
	);
	// The conversation's choice, as the page loaded it and as picked since.
	let pickedEffort = $state<{ value: ReasoningEffort | null } | null>(null);
	$effect(() => {
		void page.params?.id;
		pickedEffort = null;
	});
	// What is in force, as the model will get it: a stored choice this model does
	// not take (the chat moved to another model, or the catalogue changed) reads
	// and goes out as the nearest level it does, never as the unsupported one.
	let shownEffort = $derived.by(() => {
		const chosen = chatEffort({
			conversation: pickedEffort ? (pickedEffort.value ?? undefined) : conversationEffort,
			userDefault: $settings.reasoningEffortOverrides?.[settingsKey],
		});
		if (!chosen || !isReasoningEffort(chosen) || !effortLevels) return chosen;
		return nearestEffort(chosen, effortLevels);
	});

	function rememberModel(id: string) {
		recentIds = withRecent(recentIds, id);
		globalThis.localStorage?.setItem(RECENT_MODELS_KEY, JSON.stringify(recentIds));
	}

	async function pickModel(id: string): Promise<boolean> {
		if (requireAuthUser()) return false;
		rememberModel(id);
		const convId = page.params?.id;
		if (!convId) {
			settings.instantSet({ activeModel: id });
			return true;
		}
		try {
			await changeChat(convId, { model: id });
		} catch (err) {
			if (!(err instanceof ApiV3Error)) throw err;
			error.set(m["chat.window.switch_failed"]());
			return false;
		}
		await Promise.all([safeInvalidate(UrlDependency.Conversation), convsStore.refresh()]);
		return true;
	}

	/** In a conversation, effort is that conversation's; on a new chat it is
	 * the person's default for this model, which new chats start from. */
	async function pickEffort(level: string | undefined) {
		if (requireAuthUser()) return;
		const value = (level ?? null) as ReasoningEffort | null;
		const convId = page.params?.id;
		if (!convId) {
			const next = { ...($settings.reasoningEffortOverrides ?? {}) };
			if (value === null) delete next[settingsKey];
			else next[settingsKey] = value;
			settings.instantSet({ reasoningEffortOverrides: next });
			return;
		}
		try {
			await changeChat(convId, { reasoningEffort: value });
		} catch (err) {
			if (!(err instanceof ApiV3Error)) throw err;
			error.set(m["chat.window.effort_failed"]());
			return;
		}
		pickedEffort = { value };
	}

	/** The out-of-credit card's pick: switch this chat to the model, then run the failed turn on it. */
	let failedTurnId = $derived(
		[...messages].reverse().find((message) => message.from === "assistant")?.id
	);
	let providerRecovery = $derived<ProviderRecovery | undefined>(
		isReadOnly || deleted
			? undefined
			: {
					modelName: modelLabel(currentModel),
					models: pickerModels,
					currentId: currentModel.id,
					recentIds,
					onpick: async (id: string) => {
						const turn = failedTurnId;
						if (id === currentModel.id) {
							if (turn) onretry?.({ id: turn });
							return;
						}
						const switched = await pickModel(id);
						await tick();
						if (switched && turn) onretry?.({ id: turn });
					},
					onmore: () => {
						if (requireAuthUser()) return;
						pickerOpen = true;
					},
				}
	);

	/** The refusal card's pick: remember what the provider takes, switch, and go again. */
	async function changeEffort(payload: {
		id: Message["id"];
		level: ReasoningEffort;
		expected: ReasoningEffort[];
	}) {
		if (payload.expected.length > 0) learnedEfforts.learn(settingsKey, payload.expected);
		await pickEffort(payload.level);
		if (pickedEffort?.value === payload.level) onretry?.({ id: payload.id });
	}
	// Below `sm`, the composer's stop/mic/send controls stay pinned over its
	// bottom-right corner (unchanged from `fix/mobile-composer`); at `sm`
	// and up they render inline instead, right after the toolbar row's pill
	// group, since that pin only ever lined up with the row by coincidence
	// (brief item 2 — see the composer markup below for the long version).

	// Composer content queued from outside (e.g. an annotated artifact
	// screenshot plus its notes), consumed and cleared on arrival: files use
	// the same accept rules as paste, text appends to the editable draft
	$effect(() => {
		const pending = $pendingComposerPayload;
		if (!pending) return;
		const accepted = (pending.files ?? []).filter((file) =>
			fileMatchesAllowlist(file, activeMimeTypes)
		);
		if (accepted.length) {
			files = [...untrack(() => files), ...accepted];
		}
		if (pending.text) {
			const currentDraft = untrack(() => draft);
			draft = currentDraft.trim() ? `${currentDraft}\n\n${pending.text}` : pending.text;
		}
		pendingComposerPayload.set(undefined);
	});

	/** The composer, for its caret: the recorder takes its place while recording. */
	let composerInput: ReturnType<typeof ChatInput> | undefined = $state();
	let recordingAnchorState: DictationAnchor = { before: "", after: "" };

	// Live mode (the transcription model has one): the composer stays and the text grows in it.
	let recordingLive = $state(false);
	let liveWriter: DictationWriter | null = null;
	const transcriptionLive = $derived(
		!!(page.data as { transcriptionLive?: boolean }).transcriptionLive
	);

	function startRecording() {
		recordingAnchorState = recordingAnchor(draft, composerInput?.caret() ?? null);
		recordingLive = transcriptionLive;
		liveWriter = recordingLive ? new DictationWriter(recordingAnchorState) : null;
		isRecording = true;
	}

	async function handleLiveText(text: string) {
		const result = liveWriter?.apply(draft, text);
		if (!result) return;
		draft = result.value;
		dictated = true;
		await tick();
		composerInput?.setCaret(result.caret);
	}

	// Stop: the text stays in the box, editable, and nothing is sent.
	function handleLiveStop(result: { complete: boolean }) {
		isRecording = false;
		recordingLive = false;
		liveWriter = null;
		if (!result.complete) $error = m["chat.voice.live_incomplete"]();
	}

	// The connection broke: what was dictated so far stays.
	function handleLiveFail() {
		isRecording = false;
		recordingLive = false;
		liveWriter = null;
		$error = m["chat.voice.live_stopped"]();
	}

	// Cancel in live mode takes the dictated words back out (unless the user has edited them).
	function handleRecordingCancel() {
		const back = liveWriter?.revert(draft);
		if (back !== null && back !== undefined) draft = back;
		isRecording = false;
		recordingLive = false;
		liveWriter = null;
	}

	// The transcript goes into the composer, at the caret the recording started from, and
	// is never sent: the person reads it, fixes it and sends it themselves.
	async function handleRecordingConfirm(audioBlob: Blob) {
		isRecording = false;
		recordingLive = false;
		liveWriter = null;
		isTranscribing = true;

		try {
			const text = await transcribeRecording(audioBlob);
			if (text) {
				draft = insertTranscript(draft, recordingAnchorState, text).value;
				dictated = true;
			}
		} catch (err) {
			console.error("Could not turn your voice into text:", err);
			$error = m["chat.window.voice_failed"]();
		} finally {
			isTranscribing = false;
		}
	}

	function handleRecordingError(message: string) {
		console.error("Recording problem:", message);
		isRecording = false;
		recordingLive = false;
		liveWriter = null;
		$error = message;
	}
</script>

<svelte:window
	ondragenter={drag.enter}
	ondragleave={drag.leave}
	ondragover={(e) => {
		e.preventDefault();
	}}
	ondrop={(e) => {
		e.preventDefault();
		drag.active = false;
	}}
/>

<!-- pointer-events-none: the chat column sits at z-[-1]; this wrapper's
     hit-area would otherwise swallow every click meant for it. Children
     re-enable pointer events themselves. -->
<div class="pointer-events-none relative flex min-h-0 min-w-0">
	<ChatMessageColumn
		{messages}
		{messagesAlternatives}
		{loading}
		{pending}
		readOnly={isReadOnly}
		showPlaceholder={showPendingPlaceholder}
		conversationKey={page.params?.id}
		drawNewestOnly
		onretry={deleted ? undefined : onretry}
		onchangeeffort={deleted ? undefined : changeEffort}
		{providerRecovery}
		{onshowAlternateMsg}
		centerIntroWhenEmpty
		rail
		bind:this={column}
	>
		{#snippet afterMessage(message)}
			{#each userEditCards.get(message.id) ?? [] as card (card.edit.id)}
				<ArtifactEditCard messageId={card.messageId} edit={card.edit} />
			{/each}
		{/snippet}
		{#snippet overlay()}
			{#if canExport}
				<!-- Lives in the chat column (not the layout) so it stays visible when
				     the artifact panel is open. The export button used to sit here;
				     it moved into the artifacts pane and this menu button opens it. -->
				<div
					class="pointer-events-auto hidden md:absolute md:top-5 md:right-6 md:z-10 md:flex md:items-center md:gap-2"
				>
					{#if canExport}
						<button
							type="button"
							class="flex size-9 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-hover hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden"
							onclick={() => sidePane.toggleLibrary()}
							aria-label={m["app.mobile_nav.open_files"]()}
							title={m["app.mobile_nav.files_title"]()}
						>
							<LucidePanelRight class="size-5" />
						</button>
					{/if}
				</div>
			{/if}
			{#if featureAnnouncement && showFeatureAnnouncement}
				<FeatureAnnouncementToast announcement={featureAnnouncement} />
			{/if}
		{/snippet}
		{#snippet top()}
			{@const crumb = !!(projectId && projectName)}
			{@const shownTitle = conversationTitle && conversationTitle !== m["app.default_chat_title"]()}
			{#if crumb || shownTitle}
				<!-- A fixed row, outside the scroller: the way back (and, from md up, the
				     chat's own title, which the phone shows in its top bar) stays in view
				     at any scroll. -->
				<!-- pointer-events-none: the row spans the column, and the files button sits at its
				     right edge (same z-index, later in the tree): only the link and the title take clicks. -->
				<div
					data-testid="chat-header-row"
					class="pointer-events-none z-10 h-8 shrink-0 md:h-14 {crumb ? '' : 'max-md:hidden'}"
				>
					<div
						class="mx-auto flex h-full max-w-[48rem] items-center gap-2 px-3 sm:px-5 md:pt-4 md:pr-16"
					>
						{#if crumb}
							<a
								href="{base}/projects/{projectId}"
								data-testid="project-back"
								aria-label={m["chat.project.back_label"]({ name: projectName ?? "" })}
								class="pointer-events-auto flex w-fit max-w-[40%] shrink-0 items-center gap-1 text-xs text-ink-muted no-underline hover:text-ink"
							>
								<LucideArrowLeft class="size-3 shrink-0" />
								<span class="truncate">{projectName}</span>
							</a>
						{/if}
						{#if shownTitle}
							<span
								data-testid="chat-header-title"
								class="pointer-events-auto min-w-0 truncate text-sm font-medium text-ink-muted max-md:hidden"
							>
								{#if crumb}<span class="mr-2 text-ink-faint">·</span>{/if}{conversationTitle}
							</span>
						{/if}
					</div>
				</div>
			{/if}
		{/snippet}
		{#snippet head()}
			{#if preprompt && preprompt != currentModel.preprompt}
				<SystemPromptModal preprompt={preprompt ?? ""} />
			{/if}
		{/snippet}
		{#snippet introduction()}
			<ChatIntroduction
				docked
				{currentModel}
				onmessage={(content) => {
					onmessage?.(content);
				}}
			/>
		{/snippet}
		{#snippet tail()}
			{#if isReadOnly}
				<ModelSwitch {models} {currentModel} />
			{/if}
		{/snippet}
		{#snippet composer()}
			{#if showStarters}
				<ChatStarters onstarter={pickStarter} />
			{/if}
			<ComposerFileChips bind:files hidden={busy} />

			<div class="w-full">
				{#if pinAsks}
					<AgentNeedsLine sessions={chatAgentSessions} />
				{/if}
				{#if askQuestion}
					<AskQuestion conversationId={askQuestion.conversationId} request={askQuestion.request} />
				{/if}
				{#if modelRetired}
					<div
						role="status"
						data-testid="model-retired"
						class="mb-3 flex w-full max-w-4xl flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-line bg-sunken px-3 py-2 text-sm text-ink-muted"
					>
						<span class="min-w-0 flex-1"
							>{m["chat.window.model_retired"]({ model: modelLabel(currentModel) })}</span
						>
						<button
							type="button"
							class="btn shrink-0 rounded-lg px-2 py-1 text-sm font-medium underline"
							onclick={() => {
								if (requireAuthUser()) return;
								pickerOpen = true;
							}}
						>
							{m["chat.window.model_retired_change"]()}
						</button>
						<button
							type="button"
							class="btn shrink-0 rounded-lg px-2 py-1 text-sm text-ink-faint"
							aria-label={m["chat.window.model_retired_dismiss"]()}
							onclick={dismissRetired}
						>
							<LucideX />
						</button>
					</div>
				{/if}
				{#if modelGoneMessage}
					<div
						role="alert"
						data-testid="model-gone"
						class="mb-3 flex w-full max-w-4xl flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-danger/30 bg-danger-subtle px-3 py-2 text-sm text-danger"
					>
						<span class="min-w-0 flex-1">{modelGoneMessage}</span>
						<button
							type="button"
							class="btn shrink-0 rounded-lg px-2 py-1 text-sm font-medium underline"
							onclick={() => {
								if (requireAuthUser()) return;
								pickerOpen = true;
							}}
						>
							{m["chat.window.model_gone_switch"]()}
						</button>
					</div>
				{/if}
				<QueuedMessages
					queued={waiting}
					label={m["chat.waiting.label"]()}
					waiting={m["chat.waiting.status"]()}
					editLabel={m["chat.waiting.edit"]()}
					cancelLabel={m["chat.waiting.cancel"]()}
					filesLabel={(count) => m["chat.waiting.files"]({ count })}
					onedit={(id) => onwaitingedit?.(id)}
					oncancel={(id) => onwaitingcancel?.(id)}
				/>
				{#if deleted}
					<p id="chat-deleted-reason" class="mb-2 px-1 text-sm text-ink-muted">
						{m["chat.page.deleted_elsewhere"]()}
					</p>
				{/if}
				<form
					tabindex="-1"
					aria-label={isFileUploadEnabled ? m["chat.window.dropzone"]() : undefined}
					onsubmit={(e) => {
						e.preventDefault();
						handleSubmit();
					}}
					class={{
						"relative flex w-full max-w-4xl flex-1 flex-col rounded-card border border-line bg-surface shadow-sm transition-shadow focus-within:border-line-strong focus-within:shadow-md dark:bg-raised": true,
						"opacity-30": isReadOnly,
						"max-sm:mb-4": focused && isVirtualKeyboard(),
					}}
					style:--composer-actions-width={!loading
						? transcriptionEnabled
							? "5.25rem"
							: "2.75rem"
						: canQueue
							? transcriptionEnabled
								? "8.75rem"
								: "6.25rem"
							: "2.75rem"}
				>
					<!-- The pill row's own width cap (ChatInput.svelte) reserves
					     this much for whatever trailingActions renders. Below `sm`
					     that is unchanged (send is pinned outside this row
					     entirely; the mic button when shown adds to the reserve).
					     At `sm` and up, trailingActions now also carries the
					     mic/send controls inline (item 2) — too little room here
					     let the pill row grow wide enough to sit under them. -->
					<div class="flex w-full items-center">
						{#if isRecording && !recordingLive}
							<!-- File mode: the strip takes the composer's place (rendered below). -->
						{:else if drag.active && isFileUploadEnabled}
							<FileDropzone bind:files bind:onDrag={drag.active} mimeTypes={activeMimeTypes} />
						{:else}
							{#if appSuggestion}
								<AppSuggestionChip
									from={appSuggestion.from}
									text={appSuggestion.text}
									oninsert={insertSuggestion}
									ondismiss={() => (appSuggestion = null)}
								/>
							{/if}
							<div
								class="flex w-full flex-1 rounded-card border-none bg-transparent"
								class:paste-glow={pastedLongContent}
							>
								<ChatInput
									bind:this={composerInput}
									placeholder={isReadOnly
										? m["chat.window.read_only"]()
										: isTranscribing
											? m["chat.voice.transcribing"]()
											: m["chat.window.ask"]()}
									loading={busy}
									bind:value={draft}
									bind:dictated
									{draftKey}
									bind:files
									bind:knowledgeBases
									bind:autoApproveTools
									mimeTypes={activeMimeTypes}
									onsubmit={handleSubmit}
									{onPaste}
									disabled={isReadOnly || lastIsError}
									{modelIsMultimodal}
									bind:focused
								>
									{#snippet children()}
										{#if models.find((m) => m.id === currentModel.id)}
											<!-- Opens the picker, not the Models dialog. This control draws a
											     caret and sits in the composer row, so it reads as "change what
											     this chat runs on" — which is what it does. The Models dialog
											     is a management surface: it sets the *default* and edits
											     per-model settings. -->
											<ModelEffortPicker
												models={pickerModels}
												currentId={currentModel.id}
												{recentIds}
												efforts={effortLevels}
												effort={shownEffort}
												onpickModel={pickModel}
												onpickEffort={pickEffort}
												onmore={() => {
													if (requireAuthUser()) return;
													pickerOpen = true;
												}}
												triggerClass="inline-flex h-8 min-w-0 max-w-56 items-center gap-1.5 rounded-full px-2.5 text-sm font-medium text-ink-muted transition-colors hover:bg-hover hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden"
											>
												{#if currentModel.logoUrl}
													<img
														src={currentModel.logoUrl}
														alt=""
														class="size-3 flex-none rounded-sm border bg-surface"
													/>
												{/if}
												<span class="truncate">{modelLabel(currentModel)}</span>
											</ModelEffortPicker>
										{:else}
											<span class="inline-flex items-center text-xs text-ink-faint line-through">
												{currentModel.id}
											</span>
										{/if}
									{/snippet}
									{#snippet trailingActions()}
										<!-- Desktop only (see `trailingControls`'s own comment):
											     the error-state ChatInput above has no pill row to
											     wrap, so its pinned corner button is never at risk
											     of drifting from it — only this one is. -->
										{#if !narrowViewport.current}
											{@render trailingControls(false)}
										{/if}
									{/snippet}
								</ChatInput>

								{#if narrowViewport.current}
									{@render trailingControls(true)}
								{/if}
							</div>
						{/if}
					</div>
					{#if isRecording}
						<!-- One recorder for both modes, so a live recording that has to fall back to a
						     file carries on in the same strip. Live: below the composer, which stays. -->
						<VoiceRecorder
							live={recordingLive}
							ontext={handleLiveText}
							onlivestop={handleLiveStop}
							onlivefail={handleLiveFail}
							onlivefallback={() => {
								recordingLive = false;
								liveWriter = null;
							}}
							oncancel={handleRecordingCancel}
							onconfirm={handleRecordingConfirm}
							onerror={handleRecordingError}
							onnotice={(message) => ($error = message)}
						/>
					{/if}
				</form>

				{#snippet trailingControls(pinned: boolean)}
					<!-- Below `sm` (and always in the error state, which has no pill
					     row to wrap and so no drift to risk), these stay pinned over
					     the composer's bottom-right corner, exactly as
					     `fix/mobile-composer` left them. At `sm` and up they render
					     as ordinary flex siblings after the toolbar row's pill group
					     instead: the pin only ever lined up with that row by
					     coincidence, and stranded below it as soon as the pill row
					     wrapped to a second line or grew for any other reason (brief
					     item 2). -->
					<!-- Pinned, the buttons share one cluster; inline they are siblings of the pills. -->
					<span class={pinned ? "absolute right-2 bottom-2 flex items-end gap-1.5" : "contents"}>
						{#if loading}
							<StopGeneratingBtn
								onClick={() => {
									hapticError();
									onstop?.();
								}}
								showBorder={true}
								classNames="size-8 self-end rounded-full border border-line bg-surface transition-colors hover:bg-hover"
							/>
						{/if}
						{#if !busy && !isRecording}
							{#if transcriptionEnabled}
								<button
									type="button"
									class="btn size-8 self-end rounded-full text-ink-muted transition-colors hover:bg-hover hover:text-ink focus-visible:shadow-focus"
									disabled={isReadOnly || isTranscribing}
									onclick={startRecording}
									aria-label={isTranscribing
										? m["chat.voice.transcribing"]()
										: m["chat.window.record"]()}
								>
									{#if isTranscribing}
										<LucideLoaderCircle class="size-4 animate-spin" />
									{:else}
										<IconMic class="size-4" />
									{/if}
								</button>
								<span class="sr-only" role="status"
									>{isTranscribing ? m["chat.voice.transcribing"]() : ""}</span
								>
							{/if}
							<SendSplitButton
								disabled={(!draft && !files.length) || isReadOnly || deleted || isTranscribing}
								muted={(!draft && !files.length) || isReadOnly || deleted || isTranscribing}
								label={m["chat.window.send"]()}
								describedby={deleted ? "chat-deleted-reason" : undefined}
								title={deleted
									? m["chat.page.deleted_elsewhere"]()
									: loading
										? m["chat.waiting.send_title"]()
										: undefined}
								moreLabel={m["chat.waiting.more_send"]()}
								stopAndSendLabel={m["chat.waiting.stop_and_send"]()}
								onstopandsend={loading && onstopandsend ? handleStopAndSend : undefined}
							/>
						{/if}
					</span>
				{/snippet}
				<!-- Only the caveat of a still-empty chat sits under the composer (desktop
				     only). There is no "using tool…" line: the tool shows in the message
				     itself, and a line appearing mid-turn made the composer jump. -->
				{#if !messages.length && !loading}
					<div
						class="mt-1 flex h-4 items-center justify-center self-stretch px-0.5 text-xs whitespace-nowrap text-ink-faint max-sm:hidden"
					>
						<span>{publicConfig.PUBLIC_CAVEAT || m["chat.window.caveat"]()}</span>
					</div>
				{/if}
			</div>
		{/snippet}
	</ChatMessageColumn>

	<ArtifactPanel
		registry={artifactRegistry}
		{fileRegistry}
		items={paneItems}
		{loading}
		leafId={messages.at(-1)?.id}
		drafts={artifactDrafts}
		canScreenshot={!isReadOnly && mimeMatchesAllowlist("image/png", activeMimeTypes)}
		canPersistFiles={!isReadOnly}
		onsend={canSendFix ? sendFixRequest : undefined}
	/>
	<PreviewPane onsend={canSendFix ? sendFixRequest : undefined} />
	<TrackioPane items={paneItems} />
	<DeliverablesPanel
		items={paneItems}
		registry={artifactRegistry}
		{fileRegistry}
		agentSessions={chatAgentSessions}
		subAgents={chatSubAgents}
		onsend={canSendFix ? sendFixRequest : undefined}
	/>
	<BackgroundTaskPane />
	<SubAgentPane subAgents={chatSubAgents} />
	<AgentSessionPane />
</div>

<!-- Outside the composer's wrapper on purpose: that subtree is
     `pointer-events-none` with its own stacking, and a dialog rendered
     inside it inherits both. Modal portals anyway, but mounting it here
     keeps the reason visible. -->
{#if pickerOpen}
	<ModelPicker {models} {currentModel} onclose={() => (pickerOpen = false)} />
{/if}

<style>
	.paste-glow {
		animation: glow 1s cubic-bezier(0.4, 0, 0.2, 1) forwards;
		will-change: box-shadow;
	}

	@keyframes glow {
		0% {
			box-shadow: 0 0 0 0 rgba(59, 130, 246, 0.8);
		}
		50% {
			box-shadow: 0 0 20px 4px rgba(59, 130, 246, 0.6);
		}
		100% {
			box-shadow: 0 0 0 0 rgba(59, 130, 246, 0);
		}
	}
</style>
