<!--
	One coding session, rendered exactly like a conversation.

	The bespoke agent stack is gone: the transcript is the chat's message
	column (`ChatMessageColumn`, so the same sticky-bottom machinery, the same
	`ChatMessage` rendering), the composer is the chat's `ChatInput`, and the
	agent's frames fold into `Message[]` through the same buffering discipline
	the conversation page uses — which is what makes live updates arrive
	without a refresh by construction, not by a re-render loop of our own.

	What remains agent-specific, by the operator's design: a slim strip above
	the column carrying the workspace name and the provider/state pills, and
	the daemon's permission requests, which render as the chat's approval card
	answering through the machine link. Git changes live in the shared side
	pane; the composer carries the agent's mode and model as pills, switched
	live on the daemon rather than per send.

	The address (`?device=&ws=&agent=`) is the selection; the `{#key}` in
	`CodePanel` remounts this whole view on a new address, so the transcript
	is always a fresh replay of the daemon's log for this agent. A session
	left a moment ago reopens from the in-memory transcript cache first (shown
	at once, display only), and the fresh replay replaces it when it lands:
	the replay, never the cache, is the source of truth. The reply is NOT inserted optimistically: the stream echoes the
	person's message back, and the stream is the transcript's source of truth.
-->
<script lang="ts">
	import { planOffered } from "#lib/utils/computerAgents.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { setContext, untrack } from "svelte";
	import { replyOutcome } from "#lib/utils/permissionReply.ts";
	import { throttleTrailing } from "#lib/utils/throttleTrailing.ts";
	import { MediaQuery } from "svelte/reactivity";
	import { browser } from "$app/env";
	import { goto } from "$app/navigation";
	import type {
		ElicitationAction,
		ElicitationRequestPayload,
		ElicitationValue,
	} from "#lib/types/McpElicitation.ts";
	import {
		MessageToolUpdateType,
		MessageUpdateType,
		type MessageTurnStateUpdate,
	} from "#lib/types/MessageUpdate.ts";
	import {
		forkedFromTitle,
		type AgentCompactionUpdate,
		type AgentUsageUpdate,
		type CodeAgentSession,
		type CodeSubagent,
		type CodeSubagentAnchor,
		type CodeTurnState,
		type CodeWorkspace,
	} from "#lib/types/CodeAgent.ts";
	import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
	import type { Message, MessageFile } from "#lib/types/Message.ts";
	import { isConversationGenerationActive } from "#lib/utils/generationState.ts";
	import { agentDisplayTitle } from "#lib/utils/codeAgentTitle.ts";
	import {
		fileDownloadAllowed,
		folderDownloadAllowed,
		fileSaveBlock,
		fileUploadAllowed,
		fileSearchAllowed,
		fileWatchAllowed,
		gitAllowed,
	} from "#lib/utils/codeFiles.ts";
	import { forkableMessageIds } from "#lib/utils/codeFork.ts";
	import { shouldShowPendingPlaceholder } from "#lib/utils/pendingPlaceholder.ts";
	import { consumeAgentUpdates } from "#lib/utils/consumeAgentUpdates.ts";
	import { keepOlderMessages } from "#lib/utils/keepOlderMessages.ts";
	import { codeAgentStream } from "#lib/codeAgentStream.ts";
	import { where } from "#lib/code/v3.ts";
	import { resolveActiveModel } from "#lib/utils/activeModel.ts";
	import { onAppResume } from "#lib/utils/appResume.ts";
	import { watchCodeAsks } from "#lib/stores/codeAsks.svelte.ts";
	import { SUBAGENT_TRANSCRIPTS } from "#lib/utils/subAgents.ts";
	import { setPdfAttachmentHost } from "#lib/utils/pdfAttachment.ts";
	import {
		CodeApiError,
		cancelAgent,
		dequeueAgentMessage,
		listAgents,
		fetchAgentHistory,
		fetchSubagentTimeline,
		getAgent,
		getAgentDiff,
		getPermissionRules,
		getAutoApproval,
		listProviderModes,
		listProviderModels,
		listSubagents,
		listWorkspaces,
		respondPermission,
		respondQuestion,
		messageArrived,
		sendFollowUp,
		previewRevert,
		revertAgent,
	} from "#lib/codeApi.ts";
	import type { CodeProviderMode, CodeProviderModel } from "#lib/codeApi.ts";
	import type { PermissionRulesResult } from "#lib/types/machineProtocol.ts";
	import { ceilingOf, ceilingOfPolicy, isCapped } from "#lib/utils/permissionRules.ts";
	import { ALWAYS_CAPPED, type AlwaysCapped } from "#lib/utils/alwaysCappedContext.ts";
	import { setCodeExecutionDisabled } from "#lib/utils/execution/codeExecutionDisabled.ts";
	import { FIRST_TURN_SUBAGENT } from "#lib/utils/firstTurnSubagent.ts";
	import { FirstTurnTracker } from "#lib/utils/firstTurnTracker.svelte.ts";
	import { error as errorToast } from "#lib/stores/errors.ts";
	import { base } from "#lib/utils/base.ts";
	import { page } from "$app/state";
	import { uploadAttachments } from "#lib/utils/apiSend.ts";
	import { removeUploads, uploadsSent } from "#lib/utils/apiUpload.ts";
	import { mayHaveArrived } from "#lib/code/agentCall.ts";
	import { filesToSendAgain } from "#lib/code/retryFiles.ts";
	import { codeError } from "#lib/code/v3.ts";
	import { keepReportedUsage } from "#lib/utils/agentUsage.ts";
	import {
		dropTranscript,
		getTranscript,
		putTranscript,
		transcriptKey,
	} from "#lib/stores/agentTranscriptCache.ts";
	import { AGENT_ATTACHMENT_MIME_ALLOWLIST } from "#lib/constants/mime.ts";
	import {
		CODE_SESSION_LINKS,
		referencedSessionIds,
		type CodeSessionLinks,
	} from "#lib/utils/codeSessionLinks.ts";
	import ChatMessageColumn from "#lib/components/chat/ChatMessageColumn.svelte";
	import ArtifactPanel from "#lib/components/chat/ArtifactPanel.svelte";
	import AgentPresentedCard from "./AgentPresentedCard.svelte";
	import { setArtifactsContext } from "#lib/utils/artifactsContext.ts";
	import { presentedFilesOf, type PresentedFile } from "#lib/utils/presentedFile.ts";
	import {
		buildPresentedFileRegistry,
		buildPresentedRegistry,
		keptOnlyFiles,
	} from "#lib/utils/presentedArtifacts.ts";
	import { agentVersionUrl } from "#lib/utils/agentArtifactsApi.ts";
	import { agentEditCheck, AgentEditRefused, type AgentEditHooks } from "#lib/utils/agentEdit.ts";
	import { copyKey } from "#lib/utils/presentedArtifacts.ts";
	import { PresentedFilesStore } from "#lib/utils/presentedFiles.svelte.ts";
	import SidePane from "#lib/components/chat/SidePane.svelte";
	import AgentHeaderRow, { type PaneId, type PaneItem } from "./AgentHeaderRow.svelte";
	import AgentComposer from "./AgentComposer.svelte";
	import QueuedMessages from "./QueuedMessages.svelte";
	import AgentDialog from "./AgentDialog.svelte";
	import AgentDiff from "./AgentDiff.svelte";
	import { composerQuotes } from "#lib/stores/composerQuote.svelte.ts";
	import { codeDraftKey } from "#lib/utils/composerDraft.ts";
	import { quoteBlock } from "#lib/utils/diffHunks.ts";
	import PairDeviceDialog from "./PairDeviceDialog.svelte";
	import OpenElsewhereDialog from "./OpenElsewhereDialog.svelte";
	import { isOpenElsewhere, unlessOpenElsewhere } from "#lib/stores/openElsewhere.svelte.ts";
	import RetryNotice from "./RetryNotice.svelte";
	import SubagentCard from "./SubagentCard.svelte";
	import HandoffDialog from "./HandoffDialog.svelte";
	import CodeConfirmDialog from "./CodeConfirmDialog.svelte";
	import CodeFiles from "./CodeFiles.svelte";
	import CodeTerminals from "./CodeTerminals.svelte";
	import CodeArtifacts from "#lib/components/code/CodeArtifacts.svelte";
	import CodeTasks from "./CodeTasks.svelte";
	import { latestPlan, planIsActive, planKey, planProgress } from "#lib/utils/codeTasks.ts";
	import AskQuestion from "#lib/components/chat/AskQuestion.svelte";
	import { firstQuestionFor } from "#lib/stores/pendingQuestion.ts";
	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import { codeNav } from "#lib/stores/codeNav.svelte.ts";
	import { codeEnrollment } from "#lib/stores/codeEnrollment.svelte.ts";
	import LucideCodeXml from "~icons/lucide/code-xml";
	import LucideRefreshCw from "~icons/lucide/refresh-cw";
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonMessage from "#lib/components/skeleton/SkeletonMessage.svelte";
	import LucideGitFork from "~icons/lucide/git-fork";
	import LucideListChecks from "~icons/lucide/list-checks";
	import * as s from "#lib/components/overlay/styles.ts";

	/** The chat's file-artifact registry has nothing here: files the agent showed are
	 * cards read from the computer, not outputs of a run. */

	interface Props {
		deviceId: string;
		agentId: string;
		/** The workspace the address named, so the strip can name it without guessing. */
		workspaceId?: string;
		/**
		 * Shown beside a chat, in its side pane: the transcript, its cards and the composer
		 * only. No side pane or panels of its own, no phone top bar, nothing that reads or
		 * changes the page address, and nothing shared with the chat (its artifacts, draft
		 * or quotes).
		 */
		embedded?: boolean;
	}

	let { deviceId, agentId, workspaceId, embedded = false }: Props = $props();
	// Never the chat's own: nothing here offers its sub-agents or edits its attachments.
	// svelte-ignore state_referenced_locally
	if (embedded) {
		setContext(SUBAGENT_TRANSCRIPTS, false);
		setPdfAttachmentHost({
			conversationId: () => undefined,
			answerMessageId: () => undefined,
			hasFile: () => false,
		});
	}

	/** Whether `CodePanel`'s probe (on agent open, on device switch) last
	 * found this device's enrollment expired — the composer refuses to send
	 * on it, and the pointer to fix it is the same re-enroll dialog the pill
	 * opens. */
	let enrollmentExpired = $derived(codeEnrollment[deviceId] === "expired");
	let showReenroll = $state(false);

	let agent = $state<CodeAgentSession | null>(null);
	// The composer's option lists (modes/models/feature catalog), fetched
	// HERE rather than in the composer: the view's own effects re-run when
	// the device row lands (the e2e caught the composer's effects running
	// once under hydration and never again), and the view already owns the
	// snapshot read that tells them what provider to ask.
	let modes = $state<CodeProviderMode[] | null>(null);
	let modesFailure = $state<string | null>(null);
	let models = $state<CodeProviderModel[] | null>(null);
	let modelsFailure = $state<string | null>(null);
	/** The model this session runs on, as the provider list names it: the
	 * session's own choice, or the backend's default when it has none. */
	const activeModelId = $derived(agent?.modelId ?? models?.find((model) => model.isDefault)?.id);
	/** Whether the composer offers images: the backend must take them at all
	 * (`hello` capability `images`) and the session's own model must claim
	 * them (`Model.images`, carried by the provider list). A model the list
	 * does not name — or one that says nothing — fails closed. */
	const modelIsMultimodal = $derived.by(() => {
		const backend = codeDeviceList.devices
			.find((d) => d.id === deviceId)
			?.backends?.find((b) => b.id === agent?.provider)?.capabilities;
		return (
			Boolean(backend?.images) &&
			models?.find((model) => model.id === activeModelId)?.images === true
		);
	});
	/** Models the machine listed but its enrollment policy keeps off the panel. */
	let modelsHidden = $state(0);
	/** The machine's `permission.rules` answer for this session: the rules in
	 * force, its mode, its exceptions, the ceiling. One read, shared by the
	 * Permissions line, the selector's note and the card's Always button. Null
	 * until it lands and on a machine that predates the op. */
	let permissionRules = $state<PermissionRulesResult | null>(null);
	/** Whether a reviewer stands behind Auto on this deployment (ADR 0107); null until known. */
	let autoApproval = $state<Awaited<ReturnType<typeof getAutoApproval>> | null>(null);
	$effect(() => {
		void getAutoApproval()
			.then((v) => (autoApproval = v))
			.catch(() => (autoApproval = null));
	});
	/** The agent's working directory, from the same read. */
	let agentCwd = $state<string | null>(null);
	let workspace = $state<CodeWorkspace | null>(null);
	/** Below `sm`, where the pane covers the chat and never opens itself. */
	const narrowViewport = new MediaQuery("(max-width: 639px)");
	let messages = $state<Message[]>([]);
	let pending = $state(false);
	let failure = $state<string | null>(null);
	/** Why the stream is waiting, while it is. */
	let streamNotice = $state<string | null>(null);
	/** The session is open in a terminal and cannot be read: the sentence, in the transcript's
	 * place. */
	let lockedElsewhere = $state<string | null>(null);
	/** The machine's whole transcript is still replaying into `messages`
	 * (a fresh subscription's history, or a rollback's re-replay): the
	 * transcript area shows a loading state instead of the turns, and the
	 * first paint of the real transcript lands at the bottom (see
	 * `ChatMessageColumn`'s historyPending). */
	let historyPending = $state(false);
	// The shared timing rule for the first load of a transcript: nothing for a fast open, and a
	// skeleton that appeared stays at least ~300 ms. The column is held on the skeleton until the
	// rule lets go (`transcriptGate`), so the turns still mount in one step, at the newest message.
	const transcriptSkeleton = delayedLoading(() => historyPending);
	const transcriptGate = $derived(historyPending || transcriptSkeleton.visible);
	/** `messages` is a COPY of this session's transcript from the in-memory
	 * cache (`agentTranscriptCache`), shown at once while the fresh replay
	 * folds off-screen; false once that replay has been swapped in (and for
	 * every cold open). While true the copy is DISPLAY ONLY — it may be stale
	 * by whatever happened since this view last left the session — so, the
	 * minimal safe rule: paging, retry/edit and fork are off, and a permission
	 * card in it refuses to answer ("refreshing"). The composer stays usable
	 * (a send goes to the machine, not to the copy); the window is the time
	 * the replay takes. */
	let cachedView = $state(false);
	/** The fresh replay's own array while `cachedView` shows the copy: a
	 * `$state` proxy so that, once it becomes `messages`, the fold that keeps
	 * appending the live tail to it still drives rendering. */
	let staging = $state<Message[]>([]);
	/** Set by a rollback/undo: the history changed on the machine, so the
	 * next run neither saves the old transcript nor reads the cache. */
	let skipCacheOnce = false;
	/** Paging the older transcript (§6 `session.history`): whether older
	 * pages exist behind what is loaded, from the bridge's `historyMeta`
	 * frame. Null while unknown — an older galopin never sends the frame,
	 * and nothing pages there. */
	let historyHasMore = $state<boolean | null>(null);
	/** The cursor the next older page continues from: the machine's own
	 * oldest-sent message id (historyMeta, then each page's `before`). The
	 * first bubble's id is only the fallback — a bubble the fold opened
	 * without a machine id would otherwise stop the paging silently. */
	let historyBefore: string | null = null;
	/** One older page in flight; errors keep their own row with a retry. */
	let historyFetching = $state(false);
	let historyError = $state<string | null>(null);
	/** Bumped every time the transcript is rebuilt from scratch (a new
	 * address, a rollback, a machine restart): an in-flight page fetch from
	 * the old transcript is discarded instead of prepended into the new. */
	let pagingEpoch = 0;
	/** The latest usage/compaction side-channel frames (M3) — the fold's
	 * onUsage/onCompaction never touch `messages`, so these track separately. */
	let usage = $state<AgentUsageUpdate["usage"] | null>(null);
	let lastCompaction = $state<AgentCompactionUpdate | null>(null);
	/** Follow-ups the machine holds for the running turn (`queued` frames; capability `queue`). */
	let queued = $state<Array<{ id: string; text: string; files?: number }>>([]);
	async function cancelQueued(id: string) {
		try {
			await dequeueAgentMessage(deviceId, agentId, id);
		} catch (e) {
			// already sent: the list is corrected by the machine's next frame
			if (!(e instanceof CodeApiError && e.status === 404)) {
				errorToast.set(e instanceof Error ? e.message : String(e));
			}
		}
	}

	/** Whether this agent's backend advertised the `usage` capability in
	 * `hello` — the meter hides entirely otherwise. `codeDeviceList` is the
	 * same shared poll the sidebar tree reads its device rows from. */
	let usageSupported = $derived(
		codeDeviceList.devices
			.find((d) => d.id === deviceId)
			?.backends?.find((b) => b.id === agent?.provider)?.capabilities.usage ?? false
	);

	/** The device's own row from the shared poll (`codeDeviceList`) says it
	 * is unreachable. Read directly from that store rather than the agent
	 * snapshot: an address opened straight from a link or a stale tab never
	 * goes through `CodeNavTree`'s own offline gate (X4), so this view has
	 * to make the same call itself — before it ever asks the daemon for
	 * anything, not after the 502 comes back. */
	let deviceOffline = $derived(
		codeDeviceList.devices.find((d) => d.id === deviceId)?.online === false
	);
	/** Whether the poll has answered at all yet for this device. The poll's
	 * first fetch is still in flight on a fresh mount, so `deviceOffline`
	 * alone reads `false` for an "unknown" device exactly as it would for a
	 * known-online one — every fetch below would race the poll and fire
	 * before it ever had a chance to say "offline". Holding those fetches
	 * until the row is known (one poll tick, imperceptible) is what actually
	 * closes that race; the offline banner stays keyed on `deviceOffline`
	 * alone so it never flashes for a device that turns out to be online. */
	let deviceKnown = $derived(codeDeviceList.devices.some((d) => d.id === deviceId));
	let skipMachineFetches = $derived(!deviceKnown || deviceOffline);

	/** Whether the backend takes files and images with a prompt (`hello`
	 * capabilities); the composer offers no attachment picker otherwise. */
	let filesSupported = $derived.by(() => {
		const caps = codeDeviceList.devices
			.find((d) => d.id === deviceId)
			?.backends?.find((b) => b.id === agent?.provider)?.capabilities;
		return Boolean(caps?.files || caps?.images);
	});
	/** Retry and rollback: the backend can roll a session back to before one
	 * of its user messages (`hello` capability `revert`), and whether that
	 * also restores files (`revertFiles`; opencode's snapshots are git-based,
	 * so only in a git repository). */
	let revertSupported = $derived.by(() => {
		const caps = codeDeviceList.devices
			.find((d) => d.id === deviceId)
			?.backends?.find((b) => b.id === agent?.provider)?.capabilities;
		return Boolean(caps?.revert);
	});
	/** A rollback can be undone: opencode keeps it until the next prompt, Vibe's rewind is final
	 * (`unrevert`; an older machine omits it and had both with `revert`). */
	let unrevertSupported = $derived.by(() => {
		const caps = codeDeviceList.devices
			.find((d) => d.id === deviceId)
			?.backends?.find((b) => b.id === agent?.provider)?.capabilities;
		return caps?.unrevert !== false;
	});
	/** The explorer: on for this deployment, implemented by this galopin,
	 * and not vetoed by the machine (then the button says how to allow it). */
	let filesOffered = $derived(
		page.data.codeFilesEnabled === true &&
			codeDeviceList.devices.find((d) => d.id === deviceId)?.machine?.capabilities.files === true
	);
	let filesVetoed = $derived(
		codeDeviceList.devices.find((d) => d.id === deviceId)?.policy?.files === "off"
	);
	/** The agent can show the user a file (`show_user`, hello capability `showUser`):
	 * its cards read the file back through the explorer's own ops, so they need the
	 * explorer too. An older galopin shows no card: the call stays a plain tool row. */
	let presentedOffered = $derived(
		!embedded &&
			filesOffered &&
			!filesVetoed &&
			codeDeviceList.devices
				.find((d) => d.id === deviceId)
				?.backends?.find((b) => b.id === agent?.provider)?.capabilities.showUser === true
	);
	/** Files the agent showed, in transcript order, and what the computer says of
	 * them now. The cards, the registry the chat's artifact panel reads, and the
	 * panel's own refresh all hang off these (docs/agents-panel.md "Files an agent shows you"). */
	let shownFiles = $derived(presentedOffered ? presentedFilesOf(messages) : []);
	let presentedWorkspaceId = $derived(workspace?.id ?? workspaceId ?? agent?.workspaceId);
	let presentedStore = $derived(
		deviceId && presentedWorkspaceId
			? new PresentedFilesStore(deviceId, presentedWorkspaceId, agentId)
			: null
	);
	/** Those, after the ones only Cerea's copies still tell of: what the Artifacts view lists. */
	let sessionFiles = $derived([
		...(presentedOffered ? keptOnlyFiles(shownFiles, presentedStore?.copies ?? {}) : []).reverse(),
		...shownFiles,
	]);
	let presentedRegistry = $derived(
		buildPresentedRegistry(
			sessionFiles,
			presentedStore?.live ?? {},
			presentedStore?.kept,
			deviceOffline && presentedStore?.copiesRead === true
		)
	);
	/** Images, PDFs and Office files Cerea kept a copy of: the chat's file view opens them. */
	let presentedFileRegistry = $derived(
		buildPresentedFileRegistry(sessionFiles, presentedStore?.kept)
	);
	/** A kept file's version is served from Cerea's copy, by its artifact and version. */
	function presentedFileUrl(version: { name: string; sha256: string }): string | undefined {
		const copy = presentedStore?.copies[version.name];
		const held = copy?.versions.find((v) => v.sha256 === version.sha256);
		return copy && held ? agentVersionUrl(copy.id, held.id) : undefined;
	}
	/**
	 * Share link… (ADR 0150 item 3): only a version Cerea holds a copy of. The panel's version
	 * numbers count the copies first, so number n is the n-th copy; one past them is the file as
	 * it is on the computer, which has no copy to share.
	 */
	function presentedAgentShare(
		identifier: string,
		version: number
	): { fileId: string; versionId: string; latest: number } | undefined {
		const path = identifier.startsWith("show:") ? identifier.slice(5) : identifier;
		const copy = presentedStore?.copies[path];
		const held = copy?.versions[version - 1];
		return copy && held?.id
			? { fileId: copy.id, versionId: held.id, latest: copy.versions.length }
			: undefined;
	}
	/** "Delete older versions" of a shown file's copies. */
	async function presentedDeleteOlder(
		identifier: string
	): Promise<{ deleted: number; keptShared: number }> {
		const path = identifier.startsWith("show:") ? identifier.slice(5) : identifier;
		return (await presentedStore?.deleteOlder(path)) ?? { deleted: 0, keptShared: 0 };
	}
	/**
	 * Edit… for a file the agent showed (ADR 0150 item 4): the chat's Markdown editor and table grid,
	 * saved by writing the file back to the computer. Offered only where files may be written (the
	 * deployment's switch, this galopin and the machine's policy), for the newest copy Cerea holds,
	 * and only when no later "current file" follows it (that one has no copy to guard the write).
	 * With the computer offline Edit is still there: saving is refused with a plain message.
	 */
	const pathOf = (identifier: string) =>
		identifier.startsWith("show:") ? identifier.slice(5) : identifier;
	const editCheck = (identifier: string, versionNumber: number) => {
		const path = pathOf(identifier);
		const copy = presentedStore?.copies[path];
		const sha = copy?.versions[versionNumber - 1]?.sha256;
		return agentEditCheck({
			path,
			versionNumber,
			copy,
			listed: presentedRegistry.artifacts.get(identifier)?.versions.length ?? 0,
			writable: filesOffered && !filesVetoed && fileSaveBlocked === null,
			text: copy && sha ? presentedStore?.texts[copyKey(copy.id, sha)] : undefined,
		});
	};
	const presentedEdit: AgentEditHooks = {
		canEdit: (identifier, versionNumber) => editCheck(identifier, versionNumber).kind,
		editNote: (identifier, versionNumber) => editCheck(identifier, versionNumber).note,
		baseVersion(identifier, versionNumber) {
			return presentedStore?.copies[pathOf(identifier)]?.versions[versionNumber - 1]?.id ?? null;
		},
		async save(identifier, content, session, baseVersionId) {
			if (!presentedStore) throw new AgentEditRefused("failed");
			return presentedStore.saveEdit(pathOf(identifier), content, session, baseVersionId);
		},
		async reload(identifier) {
			const shown = [...sessionFiles].reverse().find((p) => `show:${p.path}` === identifier);
			if (shown) await presentedStore?.refresh(shown);
		},
	};
	setArtifactsContext({
		get registry() {
			return presentedRegistry;
		},
		get fileRegistry() {
			return presentedFileRegistry;
		},
		panel: sidePane,
	});
	// Ask the computer about what the transcript names, once per file shown (and
	// again for a new call): a file that is gone or changed says so on its card.
	// Keyed by what was shown, not by the array: `messages` changes on every token.
	let shownKey = $derived(shownFiles.map((p) => `${p.callId}:${p.revision}`).join("|"));
	$effect(() => {
		const store = presentedStore;
		if (!store || skipMachineFetches || !shownKey) return;
		untrack(() => void store.sync(shownFiles));
	});
	// The Artifacts view also lists what Cerea kept, so it needs the copies with nothing on the page.
	$effect(() => {
		const store = presentedStore;
		if (store && sidePane.open && sidePane.view === "artifacts")
			untrack(() => void store.loadCopies());
	});
	// Opening the panel (or clicking the card again) refreshes that file: a file the
	// agent rewrote since shows its current version, with the "changed" note.
	$effect(() => {
		const store = presentedStore;
		void sidePane.revealNonce;
		const id = sidePane.open && sidePane.view === "artifact" ? sidePane.identifier : null;
		if (!store || !id?.startsWith("show:") || skipMachineFetches) return;
		const wanted = untrack(() => [...sessionFiles].reverse().find((p) => `show:${p.path}` === id));
		// Then the first open keeps a copy in Cerea (ADR 0150 item 3), after the computer's file
		// was read, so a page's files are known.
		if (wanted) untrack(() => void store.refresh(wanted).then(() => store.openCopy(wanted)));
	});
	// The version on show is read back from Cerea's copy, so it opens with the computer offline.
	$effect(() => {
		const store = presentedStore;
		void sidePane.revealNonce;
		const id = sidePane.open && sidePane.view === "artifact" ? sidePane.identifier : null;
		const pinned = sidePane.version;
		if (!store || !id?.startsWith("show:")) return;
		const wanted = untrack(() => [...sessionFiles].reverse().find((p) => `show:${p.path}` === id));
		if (!wanted) return;
		void store.loadCopies();
		// Read here, not after the load: a copy made by this open lands in `copies` and re-runs this.
		const versions = store.copies[wanted.path]?.versions ?? [];
		const shownVersion = versions[Math.min(pinned ?? versions.length, versions.length) - 1];
		if (shownVersion) untrack(() => void store.readCopy(wanted, shownVersion.sha256));
	});
	/** The explorer's editor (files.write): the deployment's switch, this
	 * galopin implementing it, and the machine's policy allowing it. */
	let fileSaveBlocked = $derived(
		fileSaveBlock(
			page.data.codeFileWriteEnabled === true,
			codeDeviceList.devices.find((d) => d.id === deviceId)
		)
	);
	let filesWritable = $derived(fileSaveBlocked === null);
	/** Bumped when a turn settles, so the explorer re-reads what an agent wrote. */
	let filesTurnKey = $state(0);
	let lastTurnState: string | undefined;
	/** Bumped when the Permissions line may be stale: a turn settled or an ask
	 * was answered ("always" adds a saved approval; a reject can end the
	 * session's other pending asks), so it re-reads the machine's word. */
	let permissionsKey = $state(0);
	$effect(() => {
		const state = shownState;
		// Any change of the turn's state may follow a write (a turn that waited for an
		// approval can settle in the same tick as its tool), and a re-read is cheap.
		if (lastTurnState !== undefined && state !== lastTurnState) filesTurnKey += 1;
		if (lastTurnState !== undefined && lastTurnState !== state) permissionsKey += 1;
		lastTurnState = state;
	});
	/** Read what the machine says is in force. Keeps the last good answer on a
	 * failed read (a line that was right a moment ago is better than none), and
	 * drops it on a 404: an older machine has no such op, so nothing draws. */
	async function loadPermissionRules() {
		try {
			permissionRules = await getPermissionRules(deviceId, agentId);
		} catch (err) {
			if (err instanceof CodeApiError && err.status === 404) permissionRules = null;
		}
	}
	let haveAgent = $derived(agent !== null);
	$effect(() => {
		void permissionsKey;
		void deviceId;
		void agentId;
		if (skipMachineFetches || !haveAgent) return;
		void untrack(() => loadPermissionRules());
	});
	/** The ceiling the machine reports, or the one its `hello` carries when the
	 * read says none: what the card's Always button and the selector's note
	 * consult. */
	let ceiling = $derived.by(() => {
		const read = permissionRules ? ceilingOf(permissionRules) : {};
		return Object.keys(read).length > 0
			? read
			: ceilingOfPolicy(codeDeviceList.devices.find((d) => d.id === deviceId)?.policy);
	});
	/** The terminal (ADR 0090 §6.1): the double veto's two halves — the
	 * deployment switch (hidden entirely when off) and the machine's own
	 * policy (shown disabled, with the exact re-enroll fix, when off). */
	let terminalOffered = $derived(
		page.data.codeTerminalEnabled === true &&
			codeDeviceList.devices.find((d) => d.id === deviceId)?.machine?.capabilities.terminal === true
	);
	let terminalVetoed = $derived(
		codeDeviceList.devices.find((d) => d.id === deviceId)?.policy?.terminal !== "allowed"
	);
	let effortsSupported = $derived.by(() => {
		const caps = codeDeviceList.devices
			.find((d) => d.id === deviceId)
			?.backends?.find((b) => b.id === agent?.provider)?.capabilities;
		return Boolean(caps?.efforts);
	});
	let planSupported = $derived(
		planOffered(
			codeDeviceList.devices.find((d) => d.id === deviceId),
			agent?.provider
		)
	);
	/** The `/` menu's capability gates: compact and rollback exist only for a
	 * backend that reports them (the same word ContextMeter's "Compact now"
	 * and the transcript's retry read). */
	let compactSupported = $derived.by(() => {
		const caps = codeDeviceList.devices
			.find((d) => d.id === deviceId)
			?.backends?.find((b) => b.id === agent?.provider)?.capabilities;
		return Boolean(caps?.compact);
	});
	/** A prompt sent mid-turn is accepted: folded into the running turn (`hello`
	 * capability `steer`) or held and sent when it ends (`queue`, shown above the
	 * composer), so the composer keeps Send beside Stop. */
	let steerSupported = $derived.by(() => {
		const caps = codeDeviceList.devices
			.find((d) => d.id === deviceId)
			?.backends?.find((b) => b.id === agent?.provider)?.capabilities;
		return Boolean(caps?.steer || caps?.queue);
	});
	/** The capability alone, whatever git says: for a computer that lists the files itself. */
	let revertFilesSupported = $derived.by(() => {
		const caps = codeDeviceList.devices
			.find((d) => d.id === deviceId)
			?.backends?.find((b) => b.id === agent?.provider)?.capabilities;
		return Boolean(caps?.revertFiles);
	});
	let revertRestoresFiles = $derived.by(() => {
		const caps = codeDeviceList.devices
			.find((d) => d.id === deviceId)
			?.backends?.find((b) => b.id === agent?.provider)?.capabilities;
		return Boolean(caps?.revertFiles) && workspace?.isGitRepo === true;
	});

	/** The computer can name the files a rollback would restore (`revertPreview`). */
	let revertPreviewSupported = $derived.by(() => {
		const caps = codeDeviceList.devices
			.find((d) => d.id === deviceId)
			?.backends?.find((b) => b.id === agent?.provider)?.capabilities;
		return Boolean(caps?.revertPreview);
	});

	/** Where the transcript's user files are served from: the session's own store. */
	let attachmentUrl = $derived.by(() => {
		const session = `${base}/api/v3/agents/attachments/content?${where(deviceId, { agentId })}`;
		return (sha: string) => `${session}&fileId=${encodeURIComponent(sha)}`;
	});

	// The mobile top bar names the screen it is on; chats get their title
	// from the conversations store, and an agent is not one — it reports
	// itself here, and clears the slot when the screen goes away.
	$effect(() => {
		if (embedded) return;
		codeNav.agentTitle = agent
			? agentDisplayTitle(agent.title, workspace, m["code.nav.new_session"]())
			: "";
		return () => (codeNav.agentTitle = "");
	});

	// A fresh agent screen owns the side pane: whatever a previous surface
	// left open is not this agent's content.
	$effect(() => {
		if (embedded) return;
		sidePane.reset();
		return () => sidePane.reset();
	});

	// Reattach on reload: the side pane itself is ephemeral UI state
	// (sidePane.svelte.ts), wiped by the reset above on every mount like
	// every other view here (Changes, Files) — a full page reload is a
	// fresh mount. The terminal alone remembers it was open, in
	// sessionStorage keyed by this agent, and reopens once the device/
	// policy data terminalOffered depends on has loaded (which the reset
	// above cannot wait for, since it must always run once regardless).
	function terminalOpenKey(): string {
		return `code-terminal-open:${agentId}`;
	}
	let terminalRestoreChecked = false;
	$effect(() => {
		if (embedded || !browser || terminalRestoreChecked || !terminalOffered) return;
		terminalRestoreChecked = true;
		if (sessionStorage.getItem(terminalOpenKey()) === "1") {
			sidePane.openTerminal();
		}
	});
	$effect(() => {
		// Gated on the restore effect having run at least once: on mount the
		// pane is briefly closed (the reset effect above) before
		// terminalOffered's async data arrives, and without this gate that
		// transient "closed" state would clear the marker before the
		// restore effect ever got to read it — every reload would look
		// like a fresh close.
		if (!browser || !terminalRestoreChecked) return;
		if (sidePane.open && sidePane.view === "terminal") {
			sessionStorage.setItem(terminalOpenKey(), "1");
		} else {
			sessionStorage.removeItem(terminalOpenKey());
		}
	});

	// Tracked on `deviceOffline`, not a one-shot `onMount`: an address can be
	// opened straight at an already-offline device (a link, a stale tab), and
	// a device that goes offline mid-session and reconnects needs its
	// snapshot and workspace re-read the same way a fresh mount would — the
	// daemon is never even asked while `deviceOffline` is known true, which
	// is what keeps this from generating a 502 (and a server-side log line)
	// on every poll tick of an offline machine.
	$effect(() => {
		if (skipMachineFetches) return;
		void deviceId;
		void agentId;
		snapshotEpoch += 1;
		snapshotLive = true;
		modelRetries = 0;
		refreshAgent();
		(async () => {
			if (!workspaceId) return;
			try {
				workspace =
					(await listWorkspaces(deviceId)).workspaces.find((w) => w.id === workspaceId) ?? null;
			} catch {
				workspace = null;
			}
		})();
		// Back from the background, a model that never came is asked for again.
		const stopResume = onAppResume(() => {
			modelRetries = 0;
			if (modelUnknown()) void refreshAgent();
		});
		return () => {
			stopResume();
			clearTimeout(modelRetryTimer);
			snapshotEpoch += 1;
			snapshotLive = false;
		};
	});

	/** Bumped when the view moves to another session or its computer goes away:
	 * an answer that lands after that is of the old one, and dropped. */
	let snapshotEpoch = 0;
	/** Off while the computer is offline and once the view is gone: a composer
	 * action that ends after that must not start asking again. */
	let snapshotLive = false;
	/** Waits before the session and its model list are asked for again while the
	 * model is unknown: a computer or a folder that is still starting answers
	 * the first read with an error, or with a list that is not complete yet. */
	const MODEL_RETRY_MS = [1000, 2000, 4000, 8000, 15_000];
	let modelRetries = 0;
	let modelRetryTimer: ReturnType<typeof setTimeout> | undefined;

	/** Whether the pill has no model of the list to name. */
	function modelUnknown(): boolean {
		return !agent || !resolveActiveModel(agent.modelId, models);
	}

	function retryModel() {
		clearTimeout(modelRetryTimer);
		if (!modelUnknown()) {
			modelRetries = 0;
			return;
		}
		if (modelRetries >= MODEL_RETRY_MS.length) return;
		modelRetryTimer = setTimeout(
			() => void (agent ? refreshLists() : refreshAgent()),
			MODEL_RETRY_MS[modelRetries++]
		);
	}

	/** One snapshot read, from mount and after every composer switch: the
	 * strip's pills, the composer's mode/model pills and the permission
	 * selector label from the daemon's own word, never from what a request
	 * claimed. */
	async function refreshAgent(lists = true) {
		if (!snapshotLive) return;
		const epoch = snapshotEpoch;
		try {
			const detail = await getAgent(deviceId, agentId);
			if (epoch !== snapshotEpoch) return;
			agent = detail.agent;
			agentCwd = detail.cwd;
			// The snapshot's own word, not a guess: if the daemon's last real
			// attempt on this agent already failed on an expired/revoked
			// grant, say so immediately rather than waiting on the device
			// probe's next poll to catch up.
			if (detail.enrollmentExpired) codeEnrollment[deviceId] = "expired";
			if (lists) void refreshLists();
		} catch (err) {
			if (epoch !== snapshotEpoch) return;
			// The transcript carries its own states; a strip that only
			// errors when the daemon is off is worse than fallbacks. A session
			// that is gone stays gone; anything else may pass, so what was read
			// before stays on screen.
			if (err instanceof CodeApiError && err.status === 404) {
				agent = null;
				agentCwd = null;
			} else retryModel();
		}
	}

	/** The composer's option lists, refetched after every snapshot read:
	 * they hang off the snapshot's provider, so each fresh read re-asks the
	 * daemon. A failure lands in the pill's own menu — sending a follow-up
	 * never needed the lists. */
	async function refreshLists() {
		const epoch = snapshotEpoch;
		const provider = agent?.provider;
		if (!provider) {
			modes = null;
			models = null;
			return;
		}
		// Both lists at once; each failure stays its own, and the composer's pill (modes and
		// models together) never shows one list a beat before the other.
		// The open session's folder: an ACP engine lists its models for that folder.
		const folder = agent?.workspaceId ?? workspaceId;
		const [modesResult, modelsResult] = await Promise.allSettled([
			listProviderModes(deviceId, provider, folder),
			listProviderModels(deviceId, provider, folder),
		]);
		if (epoch !== snapshotEpoch) return;
		if (modesResult.status === "fulfilled") {
			modes = modesResult.value.modes;
			modesFailure = null;
		} else {
			const err = modesResult.reason;
			modes = [];
			modesFailure = err instanceof Error ? err.message : m["code.view.could_not_modes"]();
		}
		if (modelsResult.status === "fulfilled") {
			models = modelsResult.value.models;
			modelsHidden = modelsResult.value.hidden ?? 0;
			modelsFailure = null;
		} else {
			const err = modelsResult.reason;
			models = [];
			modelsHidden = 0;
			modelsFailure = err instanceof Error ? err.message : m["code.view.could_not_models"]();
		}
		retryModel();
	}

	/** The model menu opened: the list is asked for again, as the computer may have a newer one.
	 * Quietly: what is shown stays when that fails. */
	async function refreshModelList() {
		const epoch = snapshotEpoch;
		const provider = agent?.provider;
		if (!provider || !models) return;
		const answer = await listProviderModels(
			deviceId,
			provider,
			agent?.workspaceId ?? workspaceId
		).catch(() => null);
		if (!answer || epoch !== snapshotEpoch) return;
		models = answer.models;
		modelsHidden = answer.hidden ?? 0;
	}

	// Other sessions this transcript names (a "From agent" bubble, a
	// `session_send` target, a spawn's child): one read of the machine's own
	// list per new id, so a link can carry the workspace and a title can be
	// current. An id the list does not know stays a link without a workspace,
	// which the panel resolves from the agent itself.
	let knownSessions = $state<Record<string, CodeAgentSession>>({});
	let sessionsTried = new Set<string>();
	let referencedSessions = $derived(referencedSessionIds(messages));
	$effect(() => {
		const wanted = referencedSessions.filter(
			(id) => !(id in knownSessions) && !sessionsTried.has(id)
		);
		if (wanted.length === 0 || skipMachineFetches) return;
		for (const id of wanted) sessionsTried.add(id);
		void listAgents(deviceId)
			.then(({ agents }) => {
				knownSessions = { ...knownSessions, ...Object.fromEntries(agents.map((a) => [a.id, a])) };
			})
			.catch(() => {});
	});
	const sessionLinks: CodeSessionLinks = {
		href: (sessionId) =>
			`${base}/code?device=${deviceId}&ws=${knownSessions[sessionId]?.workspaceId ?? ""}&agent=${sessionId}`,
		title: (sessionId) => knownSessions[sessionId]?.title,
	};
	setContext(CODE_SESSION_LINKS, sessionLinks);
	// The transcript below reuses the chat's message components, whose code
	// blocks otherwise auto-run a streamed-in ```python fence in the
	// browser's Pyodide: the agent quoting its own edit is not the person's
	// code and must never run there.
	setCodeExecutionDisabled();
	// The cards below hide "Always allow (this session)" for a tool the ceiling
	// holds below allow: the machine would answer once and store nothing.
	setContext<AlwaysCapped>(ALWAYS_CAPPED, (tool) => isCapped(ceiling, tool));
	// A new subagent's first turn asks whatever the setting is: the card says so,
	// reading the asking subagent's own transcript once per ask.
	const firstTurnTracker = new FirstTurnTracker(
		async (childId) =>
			(await fetchSubagentTimeline(deviceId, agentId, childId, { turnsOnly: true })).updates
	);
	setContext(FIRST_TURN_SUBAGENT, firstTurnTracker);
	// The chip draws only on an Allow root. Viewed agent first (a parent's own
	// transcript), else the fetched parent (a subagent's own view): while the
	// parent snapshot is still loading the mode is unknown and no chip draws.
	$effect(() => {
		firstTurnTracker.rootMode =
			agent?.parentId == null
				? (agent?.permissionMode ?? null)
				: (parentAgent?.permissionMode ?? null);
	});

	// A subagent's view names where it came from, with a link back: the
	// parent's own row (title, workspace), read once per parent id.
	let parentAgent = $state<CodeAgentSession | null>(null);
	let parentFetchedFor: string | null = null;
	$effect(() => {
		const parentId = agent?.parentId ?? null;
		if (parentId === parentFetchedFor) return;
		parentFetchedFor = parentId;
		parentAgent = null;
		if (!parentId) return;
		void getAgent(deviceId, parentId)
			.then((detail) => {
				if (parentFetchedFor === parentId) parentAgent = detail.agent;
			})
			.catch(() => {});
	});

	// Mounting this iterator IS the history fetch (a fresh subscription replays
	// the daemon's log before tailing), so the transcript assembles itself from
	// one source and needs no snapshot call. The fold is the chat's own turn
	// machinery; live updates land through it without a refresh.
	//
	// The fold runs untracked on purpose: it holds the `messages` array for the
	// whole subscription, and reading it tracked here would re-run this effect
	// on the very frames it folds — tearing the stream down mid-transcript.
	// The device and agent ids stay tracked: a new address restarts the replay.
	// `deviceOffline` is tracked too: no subscription is opened at all while
	// the device is known unreachable, so an offline machine never drives
	// `EventSource`'s own reconnect loop into hammering the stream endpoint
	// (and its `session.sync` failure) on a timer. The last transcript this
	// view had just sits there under the offline banner; going back online
	// re-runs this effect and replays the daemon's log fresh.
	$effect(() => {
		if (skipMachineFetches) return;
		// A rollback changes the history the machine holds: bumping this
		// restarts the subscription, which replays it from scratch.
		void streamNonce;
		const key = transcriptKey(deviceId, agentId);
		// A session this view had open recently opens on its cached copy
		// (stale-while-revalidate); a rollback's re-run never does.
		const cached = skipCacheOnce ? undefined : untrack(() => getTranscript(key));
		skipCacheOnce = false;
		let staged = cached !== undefined;
		// From a `reset` until its history is whole.
		let rebuilding = false;
		pending = false;
		if (cached) {
			messages = [...cached.messages];
			usage = cached.usage;
			lastCompaction = cached.lastCompaction;
			historyPending = false;
			cachedView = true;
			historyHasMore = cached.hasMore;
			historyBefore = cached.before;
			staging = [];
			queued = [];
		} else {
			messages = [];
			usage = null;
			lastCompaction = null;
			queued = [];
			// The replay this effect opens IS the history fetch: the transcript
			// stays gated on it until the stream's historyDone marker (or its
			// end), so a long session opens on the loading state rather than a
			// half-built transcript rendered from the top.
			historyPending = true;
			cachedView = false;
			// A rebuilt transcript starts with unknown paging: older pages
			// loaded before the reset are gone with the messages, and their
			// in-flight fetches must not land in the new one.
			historyHasMore = null;
			historyBefore = null;
		}
		historyFetching = false;
		historyError = null;
		streamNotice = null;
		lockedElsewhere = null;
		pagingEpoch += 1;
		const abort = new AbortController();
		// The array the fold appends to: `messages` itself on a cold open,
		// the off-screen `staging` proxy behind a cached copy. The same proxy
		// is what `messages` becomes at the swap, so the live tail keeps
		// rendering after it.
		const target = untrack(() => (staged ? staging : messages));
		let swapped = false;
		// The fresh replay's paging facts, held back while the cached copy
		// (and its own paging row) is on screen.
		let freshHasMore: boolean | null = null;
		let freshBefore: string | null = null;
		// Beside a chat, a stream that gave up is opened again when the app comes back (the
		// network returns, the tab wakes): until then the chat's cards answer the asks.
		let stopResume: (() => void) | undefined;
		streamEnded = false;
		/** Set by the first replay: the next one is a reconnect's. */
		let replayed = false;
		const swapIn = () => {
			if (!staged || swapped) return;
			swapped = true;
			const apply = () => {
				// The replay brings the newest page. Older pages already on screen
				// stay when it joins them, else they are dropped and page in again.
				const joined = freshHasMore ? keepOlderMessages(messages, target) : null;
				if (joined) target.splice(0, target.length, ...joined);
				messages = target;
				if (!joined) {
					historyHasMore = freshHasMore;
					historyBefore = freshBefore;
				}
				historyFetching = false;
				historyError = null;
				pagingEpoch += 1;
				cachedView = false;
			};
			if (column) column.replaceWithAnchor(apply);
			else apply();
		};
		untrack(() => {
			(async () => {
				try {
					const stream = codeAgentStream(deviceId, agentId, abort.signal);
					// Its answers clear the cards at once, and no second stream follows the session.
					const updates = watchCodeAsks(deviceId, agentId, stream);
					await consumeAgentUpdates(updates, target, {
						isAborted: () => abort.signal.aborted,
						onAbort: () => abort.abort(),
						onTurnEvent: () => (pending = false),
						onUsage: (u) => (usage = keepReportedUsage(usage, u)),
						onQueued: (q) => {
							queued = q;
							for (const entry of q) arrived(entry.id);
						},
						onUserMessage: arrived,
						onCompaction: (c) => (lastCompaction = c),
						onStreamNotice: (message) => (streamNotice = message ?? null),
						onOpenElsewhere: (message) => {
							lockedElsewhere = message;
							// What was read before it was locked is not the session as it is now.
							dropTranscript(key);
							target.length = 0;
							messages = target;
							cachedView = false;
							historyHasMore = null;
						},
						onChildActivity: (childId) => noteChildActivity(childId),
						onBackgroundWork: (counts) => noteBackgroundWork(counts),
						onHistoryDone: () => {
							rebuilding = false;
							if (staged) swapIn();
							else historyPending = false;
							saveTranscript(key);
							// Reading the history is what makes goose or Vibe open a session it
							// did not hold since it started: only now can it say the model
							// and list its modes.
							if (!agent?.modelId) void refreshAgent();
							// A snapshot carries no command counts: those shown may have changed
							// while the stream was away.
							else if (replayed && agent.background) backgroundPoll.call();
							replayed = true;
						},
						onHistoryMeta: (meta) => {
							if (staged && !swapped) {
								freshHasMore = meta.hasMore;
								freshBefore = meta.before ?? null;
								return;
							}
							historyHasMore = meta.hasMore;
							historyBefore = meta.before ?? null;
						},
						onReset: () => {
							// What is on screen stays until the new history is whole,
							// as a cached copy does.
							if (!historyPending && !cachedView) {
								messages = [...target];
								staged = true;
								swapped = false;
								cachedView = true;
							}
							rebuilding = true;
							// A cached copy is of what is being replaced.
							dropTranscript(key);
							usage = null;
							lastCompaction = null;
							queued = [];
							// The transcript was discarded and rebuilds from
							// the new epoch alone: whatever paging knew is
							// gone with it.
							freshHasMore = null;
							freshBefore = null;
							if (!staged || swapped) {
								historyHasMore = null;
								historyBefore = null;
							}
							historyFetching = false;
							historyError = null;
							pagingEpoch += 1;
						},
					});
				} catch (err) {
					if (!abort.signal.aborted) {
						failure = err instanceof Error ? err.message : m["code.view.stream_failed"]();
					}
				} finally {
					// A stream that ended on its own (the machine went away, the
					// sign-in lapsed) must not leave the pane on a skeleton
					// forever: show whatever folded, under the banner this view
					// already draws. An ABORTED fold is the re-run path instead
					// (rollback, device switch): its end lands as a microtask
					// after the new run already raised the gate, and clearing
					// here would open it while the new history is still folding.
					if (!abort.signal.aborted) {
						historyPending = false;
						if (staged && !rebuilding && target.length > 0) swapIn();
						if (embedded) {
							streamEnded = true;
							stopResume = onAppResume(() => (streamNonce += 1));
						}
					}
				}
			})();
		});
		return () => {
			abort.abort();
			stopResume?.();
			// Leaving the session (or re-running for the same one): keep the
			// transcript for the way back, unless a rollback just changed it.
			if (!skipCacheOnce && !rebuilding) saveTranscript(key);
		};
	});

	/** Remember this transcript for the way back. Only a settled one: not
	 * while the first replay is gated, and not the cached copy itself. */
	function saveTranscript(key: string) {
		if (historyPending || cachedView) return;
		try {
			putTranscript(key, {
				messages: $state.snapshot(messages) as Message[],
				hasMore: historyHasMore,
				before: historyBefore,
				usage: $state.snapshot(usage),
				lastCompaction: $state.snapshot(lastCompaction),
			});
		} catch {
			// A transcript that cannot be cloned is simply not cached.
		}
	}

	/** Rebuild the transcript from scratch (a rollback changed the machine's
	 * history): no cached copy of the old one may be shown or kept. */
	function restartStream() {
		dropTranscript(transcriptKey(deviceId, agentId));
		skipCacheOnce = true;
		streamNonce += 1;
	}

	let streamNonce = $state(0);
	/** Beside a chat: the stream gave up. The chat's cards answer the asks until it is back. */
	let streamEnded = $state(false);

	// ── Paging the older transcript (§6 `session.history`) ──────────
	//
	// The newest page arrived with the stream's snapshot; when the reader
	// scrolls within about one screen of the top and older pages exist, the
	// previous page is fetched, folded on its own, and PREPENDED — the
	// visible message stays where it was (the column's anchored prepend),
	// and the live tail's own fold keeps appending to the same array. One
	// fetch at a time; a fetch that started before a rebuild (rollback, a
	// new epoch) is discarded when it lands.
	const HISTORY_PAGE_LIMIT = 40;

	async function requestPreviousPage() {
		if (
			cachedView ||
			historyPending ||
			historyHasMore !== true ||
			historyFetching ||
			messages.length === 0
		)
			return;
		const before = historyBefore ?? messages[0].machineMessageId;
		if (!before) return;
		const epoch = pagingEpoch;
		historyFetching = true;
		historyError = null;
		try {
			const page = await fetchAgentHistory(deviceId, agentId, before, HISTORY_PAGE_LIMIT);
			if (epoch !== pagingEpoch) return;
			if (page.updates.length > 0) {
				const folded: Message[] = [];
				const abort = new AbortController();
				await consumeAgentUpdates(
					(async function* () {
						yield* page.updates;
					})(),
					folded,
					{
						isAborted: () => false,
						onAbort: () => abort.abort(),
						onTurnEvent: () => {},
					}
				);
				if (epoch !== pagingEpoch) return;
				// A page that re-answered what the transcript already holds
				// (an old cursor, a retried fetch) must not double it: the
				// machine's own ids decide, and they survive every fold.
				const known = new Set(
					messages.flatMap((x) => (x.machineMessageId ? [x.machineMessageId] : []))
				);
				const fresh = folded.filter((x) => !x.machineMessageId || !known.has(x.machineMessageId));
				// In place, never a reassignment: the live tail's fold holds
				// this same array and keeps appending where it was.
				if (fresh.length > 0) column?.prependWithAnchor(() => messages.unshift(...fresh));
			}
			historyHasMore = page.hasMore;
			if (page.before) historyBefore = page.before;
		} catch (err) {
			if (epoch !== pagingEpoch) return;
			historyError = err instanceof Error ? err.message : m["code.view.could_not_earlier"]();
		} finally {
			if (epoch === pagingEpoch) historyFetching = false;
		}
	}

	// ── Retry and rollback (capability `revert`) ────────────────────
	// Retry on an answer rolls back to the prompt that produced it and sends
	// that prompt again; editing a prompt rolls back to it and sends the new
	// text. Both confirm first, saying whether files come back too. There is
	// no undo here: the re-sent prompt is what ends a revert's undo window
	// (opencode drops the reverted turns on the next prompt).
	/** `files` is the dialog's sentence about files on disk; `attachments` are the prompt's own. */
	interface RollbackTarget {
		userMessageId: string;
		text: string;
		files: string;
		attachments: MessageFile[];
	}
	let rollback = $state<RollbackTarget | null>(null);

	// What the open confirmation lists, when the computer can say: with or without git, its
	// list is the truth. Null for a computer that cannot.
	let restore = $state<
		| { status: "loading" }
		| { status: "ready"; files: string[] }
		| { status: "failed"; error: string }
		| null
	>(null);
	let restoreRequest = 0;

	/** Ask for the list and answer the dialog's files sentence, empty when the list says it. */
	function previewRestore(userMessageId: string): string {
		// An answer for a dialog that was closed or replaced is dropped.
		const request = ++restoreRequest;
		if (!revertPreviewSupported) {
			restore = null;
			return revertRestoresFiles
				? m["code.view.files_restored"]()
				: m["code.view.files_not_restored"]();
		}
		restore = { status: "loading" };
		previewRevert(deviceId, agentId, userMessageId).then(
			({ files }) => {
				if (request === restoreRequest) restore = { status: "ready", files };
			},
			(err: unknown) => {
				if (request !== restoreRequest) return;
				const error = err instanceof Error ? err.message : m["code.confirm.refused"]();
				restore = { status: "failed", error };
			}
		);
		return "";
	}

	// ── /undo — the composer's roll-back command ─────────────────────
	// Shares the capability facts and the confirmation idiom the retry
	// action uses (same dialog, same files sentence), but never re-sends:
	// undoing the last prompt is the whole command. The machine id comes
	// from the transcript fold — the one thing only this view knows.
	let undoTarget = $state<RollbackTarget | null>(null);

	/** What a rollback dialog names: the prompt's start, or its files when it has no text. */
	function targetLabel({ text, attachments }: RollbackTarget): string {
		if (!text.trim() && attachments.length > 0) {
			return m["chat.waiting.files"]({ count: attachments.length });
		}
		return text.length > 80 ? `${text.slice(0, 80)}…` : text;
	}

	function openUndoConfirm() {
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			if (messages[i].from !== "user") continue;
			const user = messages[i];
			if (!user.machineMessageId) {
				errorToast.set(m["code.view.no_prompt_id"]());
				return;
			}
			undoTarget = {
				userMessageId: user.machineMessageId,
				text: user.content,
				files: previewRestore(user.machineMessageId),
				attachments: user.files ?? [],
			};
			return;
		}
		errorToast.set(m["code.view.nothing_to_roll_back"]());
	}

	async function confirmUndo() {
		if (!undoTarget) return;
		const { userMessageId } = undoTarget;
		try {
			await revertAgent(deviceId, agentId, userMessageId);
		} catch (err) {
			// a rollback that happened but could not restore every file still changed the
			// history: show it, then say which files remain
			undoTarget = null;
			restartStream();
			throw err;
		}
		undoTarget = null;
		restartStream();
	}

	// ── /new — the new-agent dialog on this agent's workspace ────────
	// The same AgentDialog the sidebar tree opens, hosted here because the
	// workspace object it needs is the one this view already loaded. On
	// creation the address moves to the new agent (the {#key} remount does
	// the reset); the sidebar tree picks the new row up on its own poll.
	let newAgentDialogOpen = $state(false);

	function openNewAgentDialog() {
		if (!workspace) {
			errorToast.set(m["code.view.workspace_not_loaded"]());
			return;
		}
		newAgentDialogOpen = true;
	}

	function onretry(payload: { id: Message["id"]; content?: string }) {
		const index = messages.findIndex((x) => x.id === payload.id);
		if (index < 0) return;
		// An answer retries the prompt before it; a prompt is its own point.
		let userIndex = index;
		while (userIndex >= 0 && messages[userIndex].from !== "user") userIndex -= 1;
		const user = messages[userIndex];
		if (!user?.machineMessageId) return;
		rollback = {
			userMessageId: user.machineMessageId,
			text: payload.content ?? user.content,
			files: previewRestore(user.machineMessageId),
			attachments: user.files ?? [],
		};
	}

	async function confirmRollback() {
		const target = rollback;
		if (!target) return;
		const { userMessageId, text, attachments } = target;
		// Read before anything is rolled back: a failure leaves the session as it is.
		const files = await filesToSendAgain(text, attachments, attachmentUrl);
		// The dialog was closed or replaced while the files were read.
		if (rollback !== target) return;
		await revertAgent(deviceId, agentId, userMessageId);
		rollback = null;
		restartStream();
		// A refused resend is already on the banner; nothing else to keep here. Its text is quoted
		// from the transcript, whoever wrote it first (ADR 0156).
		await handleSend(text, files, true).catch(() => undefined);
	}

	let loading = $derived(isConversationGenerationActive(messages));
	let lastMessage = $derived(messages.at(-1));
	let showPlaceholder = $derived(
		shouldShowPendingPlaceholder({
			pending,
			resuming: false,
			lastMessage: lastMessage ?? undefined,
		})
	);

	/** The last assistant message's turn state — the pills' live signal. */
	let liveTurn = $derived.by(() => {
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const message = messages[i];
			if (message.from !== "assistant") continue;
			const updates = message.updates ?? [];
			for (let j = updates.length - 1; j >= 0; j -= 1) {
				const update = updates[j];
				if (update.type === MessageUpdateType.TurnState) return update;
			}
			break;
		}
		return undefined as MessageTurnStateUpdate | undefined;
	});

	/** A permission still waiting in the transcript: the turn is held on it. */
	let waitingPermission = $derived.by(() => {
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const message = messages[i];
			if (message.from !== "assistant") continue;
			const updates = message.updates ?? [];
			for (let j = updates.length - 1; j >= 0; j -= 1) {
				const update = updates[j];
				if (update.type !== MessageUpdateType.Elicitation) continue;
				// Held for the reviewer: no card yet, so the turn is not waiting on the user.
				if (update.subtype === "request") return !update.request.reviewing;
				return false;
			}
			break;
		}
		return false;
	});

	let shownState = $derived.by(() => {
		if (waitingPermission) return "waiting-permission" as CodeTurnState;
		const turn = liveTurn?.state;
		if (turn === "running") return "running" as CodeTurnState;
		if (turn === "failed") return "error" as CodeTurnState;
		if (turn === "done") return "done" as CodeTurnState;
		return agent?.state ?? ("idle" as CodeTurnState);
	});

	// Subagents and commands still working while the session is settled: the
	// pill honestly reads idle/done — this line is what says work continues.
	// Read off the daemon's `childSummary` and `background`, never inferred
	// from the transcript's markers, so it clears exactly when they do.
	let backgroundRunningCount = $derived(agent?.childSummary?.running ?? 0);
	let backgroundCommandCount = $derived(agent?.background?.running ?? 0);
	let leftRunningCount = $derived(agent?.background?.persistent ?? 0);
	let settled = $derived(shownState !== "running" && shownState !== "waiting-permission");
	let backgroundRunning = $derived(
		settled && (backgroundRunningCount > 0 || backgroundCommandCount > 0)
	);
	let backgroundWaitingCount = $derived(agent?.childSummary?.waiting ?? 0);
	/** What is at work, in one sentence. */
	let backgroundText = $derived.by(() => {
		const subagents = backgroundRunningCount;
		const commands = backgroundCommandCount;
		if (subagents > 0 && commands > 0) {
			return m["code.view.bg_both"]({
				subagents: m["code.view.bg_part_subagents"]({ count: subagents }),
				commands: m["code.view.bg_part_commands"]({ count: commands }),
			});
		}
		return commands > 0
			? m["code.view.bg_commands"]({ count: commands })
			: m["code.view.bg_running"]({ count: subagents });
	});

	// ── Tasks ─────────────────────────────────────────────────────────────
	//
	// The viewed session's own list only (a subagent's shows when that child
	// is opened): the last Plan update in its timeline, which the snapshot
	// and the live stream both produce.
	let diffRefreshKey = $state(0);
	let diffLoading = $state(true);
	/** The turn the Changes pane reviews (any message id of it); null: the whole session. */
	let reviewMessageId = $state<string | null>(null);
	/** The machine lists one turn's changes (`session.changes`). */
	let turnReviewSupported = $derived(
		codeDeviceList.devices.find((d) => d.id === deviceId)?.machine?.capabilities.sessionChanges ===
			true
	);
	/** "Review changes" goes on the last assistant message of each finished turn. */
	let reviewableIds = $derived.by(() => {
		const ids = new Set<string>();
		if (!turnReviewSupported) return ids;
		for (const [index, message] of messages.entries()) {
			if (message.from !== "assistant" || !message.machineMessageId) continue;
			const next = messages[index + 1];
			if (next && next.from !== "user") continue;
			if (!next && sessionBusy) continue;
			ids.add(message.id);
		}
		return ids;
	});
	function openReview(message: Message) {
		reviewMessageId = message.machineMessageId ?? null;
		sidePane.openDiff();
	}
	/** "Ask about this": the quote waits in this agent's composer; on a phone the
	 * pane closes so the composer is in view. Nothing is sent. */
	function askAbout(quote: string) {
		composerQuotes.add(codeDraftKey(deviceId, agentId), quote);
		if (narrowViewport.current) sidePane.close();
	}
	function askAboutFile(path: string, from: number, to: number, text: string) {
		askAbout(quoteBlock(path, from, to, text));
	}
	let latestTasks = $derived(latestPlan(messages));
	let tasksProgress = $derived(planProgress(latestTasks));
	let sessionBusy = $derived(shownState === "running" || shownState === "waiting-permission");

	// ── Fork from here ────────────────────────────────────────────────────
	//
	// Offered on every assistant message the machine can name
	// (`machineMessageId` is the boundary the handoff route cuts at) that is
	// not part of the turn still running — see `forkableMessageIds` for why
	// the message's own TurnState is the wrong fact to decide with.
	let forkableIds = $derived(forkableMessageIds(messages, sessionBusy));
	/** ChatMessage's per-message gate for the "Fork from here" action. */
	function messageActionsWhen(message: Message): boolean {
		return !cachedView && forkableIds.has(message.id);
	}
	// A list that has just become active opens the pane on its own, once,
	// on a screen with room for it, and only into an empty slot.
	$effect(() => {
		if (embedded || !latestTasks || !planIsActive(latestTasks, sessionBusy)) return;
		const key = planKey(agentId, latestTasks);
		untrack(() => sidePane.maybeAutoOpenTasks(key, !narrowViewport.current));
	});

	// ── Subagent tracking ─────────────────────────────────────────────────
	//
	// A turn may spawn subagents (the provider's Task tool). The daemon's
	// parent timeline carries each spawn as an ordinary tool call — a call
	// frame the fold already renders — but the transcript has no subagent
	// frames: `agent.provider_subagents.update` is a separate session
	// message the timeline subscription never delivers. So the roster is
	// POLLED, and only on turn boundaries: entering a running turn and
	// leaving one, derived from the same turn state the pills read. Never
	// on an interval — a subagent's row is settled data, and a timer would
	// be a second heartbeat riding a link that already has one.
	//
	// The roster is the authority for title, status and subtitle; the
	// transcript's Task tool call (matched by the descriptor's `toolCallId`)
	// is where the card anchors. Before the first pairing, a running spawn
	// tool call anchors on its name alone (`task`, opencode's spawn tool),
	// with the call's own description as the standing title; a call that
	// closes without ever being paired gives the row back to the generic
	// tool card — see ChatMessage. Subagents reported without a tool call
	// have no anchor and are not rendered: the transcript has nowhere honest
	// to put them.
	let subagentRoster = $state<CodeSubagent[]>([]);
	/** `childActivity` side-channel ticks per subagent id, from the parent
	 * stream — each expanded card re-syncs its child's timeline on its
	 * own ticks, throttled (see `SubagentCard`). */
	let childActivity = $state<Record<string, number>>({});

	let subagentsByCallId = $derived.by(() => {
		const byCallId = new Map<string, CodeSubagent>();
		for (const subagent of subagentRoster) {
			if (subagent.toolCallId) byCallId.set(subagent.toolCallId, subagent);
		}
		return byCallId;
	});

	/** The transcript's spawn tool calls, by id, with the description the
	 * call itself carried — the pre-pairing title. */
	let taskCalls = $derived.by(() => {
		const calls = new Map<string, string>();
		for (const message of messages) {
			if (message.from !== "assistant") continue;
			for (const update of message.updates ?? []) {
				if (update.type !== MessageUpdateType.Tool) continue;
				if (update.subtype !== MessageToolUpdateType.Call) continue;
				if (update.call?.name?.toLowerCase() !== "task") continue;
				const description = update.call.parameters?.["description"];
				calls.set(update.uuid, typeof description === "string" ? description : "");
			}
		}
		return calls;
	});

	let rosterPollSeq = 0;
	async function pollSubagents() {
		const seq = ++rosterPollSeq;
		try {
			const { subagents } = await listSubagents(deviceId, agentId);
			if (seq === rosterPollSeq) subagentRoster = subagents;
		} catch {
			// A failed poll keeps the previous roster — the transcript carries
			// its own states, and the next boundary re-asks.
		}
	}

	// The phase the pills already show, as a two-state boundary signal.
	// A permission hold is still inside the running turn, so it stays
	// "running" here rather than faking a boundary at each hold.
	let rosterPhase: "none" | "running" | "settled" = "none";
	$effect(() => {
		if (skipMachineFetches) return;
		const phase =
			shownState === "running" || shownState === "waiting-permission"
				? ("running" as const)
				: ("settled" as const);
		if (phase === rosterPhase) return;
		rosterPhase = phase;
		void pollSubagents();
	});

	/** A `childActivity` frame arrived for one subagent: count it, so that
	 * subagent's expanded card re-syncs its timeline (the card throttles). */
	const backgroundPoll = throttleTrailing(() => {
		void pollSubagents();
		void refreshAgent(false);
	}, 2000);
	$effect(() => () => backgroundPoll.cancel());
	function noteChildActivity(childId: string) {
		childActivity[childId] = (childActivity[childId] ?? 0) + 1;
		// While the parent is settled but a background child still works, its
		// envelopes are the only liveness signal this view gets: re-ask the
		// roster (and the snapshot carrying `childSummary`) on them,
		// throttled — with a trailing call, so the envelope that says the child
		// finished is never the one dropped — and the background banner and the
		// subagent cards settle when the child does.
		if (rosterPhase !== "settled" || skipMachineFetches) return;
		backgroundPoll.call();
	}

	/** The session's command counts changed: shown at once, and the snapshot
	 * (with its `childSummary`) is asked for again. */
	function noteBackgroundWork(counts: { running: number; persistent: number }) {
		if (!agent) return;
		agent = {
			...agent,
			background: counts.running + counts.persistent > 0 ? counts : undefined,
		};
		if (rosterPhase === "settled" && !skipMachineFetches) backgroundPoll.call();
	}

	/** The claim ChatMessage asks per tool call: does a subagent own this
	 * row? The polled roster rules; a task-named call anchors pre-pairing. */
	function subagentFor(callId: string): CodeSubagentAnchor | undefined {
		const subagent = subagentsByCallId.get(callId) ?? null;
		const description = taskCalls.get(callId);
		if (!subagent && description === undefined) return undefined;
		return {
			subagent,
			fallbackTitle: description ?? subagent?.description ?? "",
			load: subagent
				? (held) =>
						fetchSubagentTimeline(deviceId, agentId, subagent.id, { held }).then(
							(result) => result.updates
						)
				: null,
		};
	}

	const STATE_LABELS: Record<CodeTurnState, () => string> = {
		idle: m["code.view.state.idle"],
		running: m["code.view.state.running"],
		"waiting-permission": m["code.view.state.waiting_permission"],
		done: m["code.view.state.done"],
		error: m["code.view.state.error"],
	};

	/** The panels the header offers, with their live figures. */
	let changesCount = $state<number | null>(null);
	let paneItems = $derived.by<PaneItem[]>(() => {
		const items: PaneItem[] = [
			{
				id: "tasks",
				word: m["code.view.tasks"](),
				label:
					tasksProgress.total > 0
						? m["code.view.tasks_progress"]({
								done: tasksProgress.done,
								total: tasksProgress.total,
							})
						: m["code.view.tasks"](),
				badge: tasksProgress.total > 0 ? `${tasksProgress.done}/${tasksProgress.total}` : undefined,
				title: m["code.view.tasks_title"](),
				pressed: sidePane.open && sidePane.view === "tasks",
			},
			{
				id: "diff",
				word: m["code.view.changes"](),
				label: m["code.view.changes"](),
				badge: changesCount ? String(changesCount) : undefined,
				title: m["code.view.changes_title"](),
				pressed: sidePane.open && sidePane.view === "diff",
			},
		];
		if (filesOffered && (workspace?.id ?? workspaceId)) {
			items.push({
				id: "files",
				word: m["code.view.files"](),
				label: m["code.view.files"](),
				title: filesVetoed ? m["code.view.files_vetoed"]() : m["code.view.files_title"](),
				pressed: sidePane.open && sidePane.view === "files",
				disabled: filesVetoed,
				reason: filesVetoed ? m["code.view.files_vetoed"]() : undefined,
			});
		}
		if (terminalOffered && (workspace?.id ?? workspaceId)) {
			items.push({
				id: "terminal",
				word: m["code.view.terminal"](),
				label: m["code.view.terminal"](),
				title: terminalVetoed ? m["code.view.terminal_vetoed"]() : m["code.view.terminal_title"](),
				pressed: sidePane.open && sidePane.view === "terminal",
				disabled: terminalVetoed,
				reason: terminalVetoed ? m["code.view.terminal_vetoed"]() : undefined,
			});
		}
		if (presentedOffered) {
			items.push({
				id: "artifacts",
				word: m["code.view.artifacts"](),
				label: m["code.view.artifacts"](),
				title: m["code.view.artifacts_title"](),
				pressed: sidePane.open && sidePane.view === "artifacts",
			});
		}
		return items;
	});
	/** The panels sheet shows "Changes 3": read the count when it opens. */
	async function refreshChangesCount() {
		try {
			changesCount = (await getAgentDiff(deviceId, agentId)).files.length;
		} catch {
			changesCount = null;
		}
	}
	function selectPane(id: PaneId) {
		if (id === "tasks") sidePane.toggleTasks();
		else if (id === "diff") {
			reviewMessageId = null;
			sidePane.toggleDiff();
		} else if (id === "files") sidePane.toggleFiles();
		else if (id === "artifacts") sidePane.toggleArtifacts();
		else sidePane.toggleTerminal();
	}

	// The workspace's own name, from the daemon's list; unknown means the
	// strip simply carries the pills.
	let workspaceName = $derived(workspace?.name ?? "");

	async function handleSend(text: string, files: File[] = [], pasted?: boolean) {
		// The composer already refuses to submit on a known-expired
		// enrollment; this is the backstop for a send that raced ahead of
		// the probe's answer (Enter fired before `enrollmentExpired` landed).
		if (enrollmentExpired) {
			failure = m["code.view.enrollment_expired"]();
			return;
		}
		// A steer joins a turn that already shows its own indicator.
		pending = !loading;
		failure = null;
		// The send is the request to see the exchange — same contract as chat.
		column?.notifySend();
		try {
			await deliver(text, files, pasted);
		} catch (err) {
			pending = false;
			// A 401 here is the forwarder's own word that the daemon's
			// enrollment died mid-session — the pill and the composer both
			// need to know, not just this one banner.
			if (err instanceof CodeApiError && err.status === 401) {
				codeEnrollment[deviceId] = "expired";
			}
			// The dialog has said it.
			if (!isOpenElsewhere(err)) {
				failure = err instanceof Error ? err.message : m["code.view.could_not_send"]();
			}
			// Tell the composer it did not land, so it keeps the draft.
			throw err;
		}
	}

	/** A message whose answer was lost and which the session did not show: sending the same again
	 * uses the same id, so that it is never sent twice. */
	let unanswered: { key: string; messageId: string } | null = null;

	/** The messages being sent, and whether the session has shown each: it may, before the send
	 * itself fails. */
	const sending = new Map<string, boolean>();

	/** The session shows it: the same words sent later are a message of their own. */
	function arrived(messageId: string) {
		if (unanswered?.messageId === messageId) unanswered = null;
		if (sending.has(messageId)) sending.set(messageId, true);
	}

	async function deliver(text: string, files: File[], pasted?: boolean) {
		const [computer, session] = [deviceId, agentId];
		const key = JSON.stringify([
			computer,
			session,
			text,
			files.map((file) => [file.name, file.size, file.lastModified]),
		]);
		const again = unanswered?.key === key ? unanswered.messageId : null;
		// It may have turned up since: waiting for the running turn, or in the transcript.
		if (
			again &&
			(queued.some((entry) => entry.id === again) ||
				(await messageArrived(computer, session, again)))
		) {
			unanswered = null;
			pending = false;
			return;
		}
		const messageId = again ?? crypto.randomUUID();
		let uploads: string[] = [];
		sending.set(messageId, false);
		try {
			// Files go up first; the message takes them.
			if (files.length) uploads = await uploadFiles(files);
			await unlessOpenElsewhere((force) =>
				sendFollowUp(computer, session, text, messageId, uploads, pasted, force)
			);
			uploadsSent(uploads);
			unanswered = null;
		} catch (err) {
			if (mayHaveArrived(err)) {
				if (sending.get(messageId)) {
					uploadsSent(uploads);
					unanswered = null;
					pending = false;
					return;
				}
				unanswered = { key, messageId };
			} else {
				unanswered = null;
				removeUploads(uploads);
			}
			throw err;
		} finally {
			sending.delete(messageId);
		}
	}

	async function uploadFiles(files: File[]): Promise<string[]> {
		try {
			return await uploadAttachments(files, new AbortController().signal);
		} catch (err) {
			throw codeError(err);
		}
	}

	/** The stop control: ask the daemon to end the live turn. This response
	 * is the receipt, not the outcome — the transcript records the ending
	 * itself: `turn_canceled` folds to a terminal state (so the dots stop
	 * and the send button returns), and where a permission card is waiting
	 * the daemon resolves it denied, which settles the card through the
	 * fold's existing resolution path. Stopping is exactly the move for a
	 * prompt nobody wants to answer. */
	async function stopAgent(): Promise<boolean> {
		failure = null;
		try {
			await cancelAgent(deviceId, agentId);
			return true;
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.view.could_not_stop"]();
			return false;
		}
	}

	/** The agent's approval card answers through the forwarder, not the chat's
	 * elicitation endpoint — the daemon owns the request's lifetime. `scope`
	 * is only ever `"always"` (the card's "Always allow" button); "once" is
	 * the default accept, and any non-accept action is a reject regardless
	 * of scope. A subagent's card (labelled with its session by the bridge)
	 * answers through the same call with the child's session, so the reply
	 * reaches the child's own waiting request. */
	/** The trailing arguments of `respondPermission`: a relay card's ticket, and the digest of the
	 * ask as this card shows it. */
	function shownArgs(request: ElicitationRequestPayload): [string?, string?] {
		const relay = request.toolApproval?.args?.relay as { ticket?: string } | undefined;
		if (request.shown) return [relay?.ticket, request.shown];
		return relay?.ticket ? [relay.ticket] : [];
	}

	async function answerPermission(
		request: ElicitationRequestPayload,
		action: ElicitationAction,
		scope?: "always"
	): Promise<{ ok: boolean; error?: string; note?: string }> {
		// A card in the cached copy may have been answered since: refuse until
		// the fresh replay (which carries the truth) has replaced it.
		if (cachedView) {
			return { ok: false, error: m["code.view.refreshing"]() };
		}
		// Nor once the stream gave up: the card may be long answered.
		if (streamEnded) {
			return { ok: false, error: m["code.view.disconnected_answer"]() };
		}
		try {
			const reply = await respondPermission(
				deviceId,
				agentId,
				request.elicitationId,
				action === "accept" ? (scope === "always" ? "always" : "once") : "reject",
				request.childSessionId,
				// What binds the answer to the card as shown (ADR 0121).
				...shownArgs(request)
			);
			permissionsKey += 1;
			if (reply?.alreadyResolved) return { ok: true, note: m["code.view.already_answered"]() };
			return { ok: true };
		} catch (err) {
			return replyOutcome(err, m["code.view.could_not_answer"]());
		}
	}

	/** The agent-initiated question tool (user-question design): the SAME
	 * global store and card chat's own `ask_user_question` uses, keyed on
	 * this agent's id instead of a conversation id — `questionRequestedToUpdate`
	 * on the server side is what actually registers one, via the ordinary
	 * elicitation fold `consumeAgentUpdates` already runs. */
	let questionStore = $derived(firstQuestionFor(agentId));
	let askQuestion = $derived($questionStore);

	/** `content` keys are `q0`, `q1`, … in question order (see
	 * `questionRequestedToUpdate`); each value is the option label(s) picked
	 * for that question, and `respondQuestion` wants them back the same way
	 * `questionResolvedToUpdate` will read them off the resolved event. */
	async function answerQuestion(
		action: ElicitationAction,
		content?: Record<string, ElicitationValue>
	): Promise<{ ok: boolean; error?: string; closed?: boolean }> {
		if (!askQuestion) return { ok: false, error: m["code.view.no_question"]() };
		const requestId = askQuestion.request.elicitationId;
		try {
			const answers = content
				? Object.keys(content)
						.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
						.map((key) => {
							const value = content[key];
							return (Array.isArray(value) ? value : [value]).map(String);
						})
				: undefined;
			const { shown } = askQuestion.request;
			const reply = await respondQuestion(
				deviceId,
				agentId,
				requestId,
				action === "accept" ? "accept" : "decline",
				answers,
				askQuestion.request.childSessionId,
				...(shown ? [shown] : [])
			);
			if (reply?.alreadyResolved) {
				return { ok: false, closed: true, error: m["code.view.already_answered"]() };
			}
			return { ok: true };
		} catch (err) {
			return {
				ok: false,
				error: err instanceof Error ? err.message : m["code.view.could_not_answer_question"](),
			};
		}
	}

	let column: ChatMessageColumn | undefined = $state();

	// ── Fork handoff (parity plan §4.2(a)) ───────────────────────────────
	//
	// No lineage label exists on this wire, so the link back
	// is read straight off the child's own title — set once at creation by
	// the forwarder's handoff route, never touched again — rather than a
	// fetched reference. A title collision (someone renames a session to
	// start the same way) is the one false positive this accepts; the spec
	// calls that an acceptable "keep it simple" tradeoff.
	let handedOffFromTitle = $derived(forkedFromTitle(agent?.title));
	/** Any line under (or above) the header row; the row itself is in the phone top bar. */
	let headerHasLines = $derived(
		!!(
			agent?.parentId ||
			agent?.spawnedBy ||
			handedOffFromTitle ||
			backgroundRunning ||
			(shownState === "running" && liveTurn?.retry)
		)
	);

	/** The message "Fork from here" was clicked on — open state for the dialog. */
	let handoffFor = $state<Message | null>(null);
</script>

<!-- The subagent card is the panel's own renderer for the slots ChatMessage
     opens where a Task tool call is claimed: the card carries the roster
     row, the fallback title, and the transcript fetch, and ChatMessage stays
     free of any panel import. -->
{#snippet presentedCard(presented: PresentedFile)}
	{#if presentedStore}
		<AgentPresentedCard {presented} store={presentedStore} />
	{/if}
{/snippet}

{#snippet subagentCard(anchor: CodeSubagentAnchor)}
	<SubagentCard {anchor} activity={childActivity[anchor.subagent?.id ?? ""] ?? 0} />
{/snippet}

<!-- The "Fork from here" action ChatMessage opens per forkable assistant
     message (an optional prop/snippet pair, so chat itself stays
     unchanged) — opens this view's own HandoffDialog below. -->
{#snippet messageActions(message: Message)}
	{#if reviewableIds.has(message.id)}
		<button
			class="btn flex items-center gap-1 rounded-md p-1 text-xs text-ink-faint hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden"
			title={m["code.view.review_changes_title"]()}
			type="button"
			data-testid="review-changes"
			onclick={() => openReview(message)}
		>
			<LucideListChecks />
			{m["code.view.review_changes"]()}
		</button>
	{/if}
	<button
		class="btn rounded-md p-1 text-xs text-ink-faint hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden"
		title={m["code.view.fork"]()}
		aria-label={m["code.view.fork"]()}
		type="button"
		onclick={() => (handoffFor = message)}
	>
		<LucideGitFork />
	</button>
{/snippet}

<!-- pointer-events-none on every wrapper above the column, the ChatWindow
     contract: the column paints at z-[-1] (its own contract, see
     ChatMessageColumn), so any pointer-enabled ancestor between it and the
     page intercepts clicks meant for the composer — the prompt box read as
     locked while the rest stayed responsive. The column, the strip, the
     failure banner and the side pane re-enable pointer events themselves. -->
<div class="pointer-events-none flex h-full min-h-0 flex-1 flex-col">
	<!-- On a phone the name, dot and Panels button live in the top bar, so this
	     block holds only the extra lines below; with none it takes no space. -->
	<div
		class="pointer-events-auto flex flex-col gap-0.5 px-4 pt-3 pb-2 {headerHasLines
			? ''
			: embedded
				? ''
				: 'max-md:py-0'}"
		data-testid="agent-header-block"
	>
		{#if agent?.parentId}
			<a
				class="flex min-w-0 items-center gap-1 text-xs text-ink-muted hover:text-ink"
				href="{base}/code?device={deviceId}&ws={parentAgent?.workspaceId ??
					workspaceId ??
					''}&agent={agent.parentId}"
				data-testid="subagent-of"
			>
				<span class="shrink-0 rounded-sm bg-sunken px-1 text-xs font-medium uppercase"
					>{m["code.view.sub_badge"]()}</span
				>
				<span class="truncate"
					>{m["code.view.subagent_of"]({
						title: parentAgent?.title ?? m["code.view.parent_fallback"](),
					})}</span
				>
			</a>
		{/if}
		{#if agent?.spawnedBy && !agent.parentId}
			<a
				class="flex min-w-0 items-center gap-1 text-xs text-ink-muted hover:text-ink"
				href={sessionLinks.href(agent.spawnedBy.sessionId)}
				data-testid="spawned-by"
			>
				<span class="truncate"
					>{m["code.view.spawned_by"]({
						title: sessionLinks.title(agent.spawnedBy.sessionId) ?? agent.spawnedBy.title,
					})}</span
				>
			</a>
		{/if}
		<AgentHeaderRow
			name={embedded ? workspaceName : codeNav.agentTitle}
			folder={embedded ? undefined : workspaceName}
			path={workspace?.path}
			turnState={agent ? shownState : null}
			stateLabel={STATE_LABELS[shownState]()}
			engine={agent?.provider}
			{embedded}
			items={paneItems}
			onselect={selectPane}
			onopenpanels={refreshChangesCount}
		/>
		{#if handedOffFromTitle}
			<!-- A title-based link, not a fetched one (spec's "keep it simple") —
			     see the `handedOffFromTitle` derivation above. -->
			<span class="flex items-center gap-1 truncate pl-6 text-xs text-ink-muted">
				<LucideGitFork class="size-3 shrink-0" />
				{m["code.view.forked_from"]({ title: handedOffFromTitle })}
			</span>
		{/if}
		{#if backgroundRunning}
			<!-- The session is settled (its pill reads idle/done) while
			     subagents or commands still work: say so here, with the
			     daemon's own counts, rather than letting the idle pill imply
			     nothing is happening. -->
			<span
				class="flex items-center gap-1.5 truncate pl-6 text-xs text-ink-muted"
				data-testid="background-running"
			>
				<span
					class="size-2 shrink-0 animate-pulse rounded-full bg-accent-solid"
					aria-label={m["code.view.running_label"]()}
				></span>
				<span class="truncate">
					{backgroundText}
					{#if backgroundWaitingCount > 0 && backgroundRunningCount > 0}
						{m["code.view.bg_waiting"]({ count: backgroundWaitingCount })}
					{/if}
					{#if leftRunningCount > 0}
						{m["code.view.bg_left"]({ count: leftRunningCount })}
					{/if}
				</span>
			</span>
		{:else if settled && leftRunningCount > 0}
			<!-- Left running on purpose: said, not shown as work. -->
			<span class="truncate pl-6 text-xs text-ink-muted" data-testid="background-left">
				{m["code.view.bg_left"]({ count: leftRunningCount })}
			</span>
		{/if}
		{#if shownState === "running" && liveTurn?.retry}
			<!-- The model's provider is refusing (a rate limit, an outage) and
			     the backend is retrying with backoff: say so instead of
			     letting a silent running turn read as a hang. -->
			<RetryNotice retry={liveTurn.retry} />
		{/if}
		<!-- The Permissions line lived here; it is a sidebar item now
		     (CodeNavTree's "Permissions", opening the detail in a dialog),
		     so the transcript keeps this height. -->
	</div>

	{#if deviceOffline}
		<!-- The clean state this replaces: with no gate here, the strip's
		     pills just vanished (an agent snapshot the daemon never got asked
		     for), the transcript sat on "Ready when you are" as if nothing had
		     ever run, and only a send attempt surfaced anything was wrong. -->
		<div
			class="pointer-events-auto mx-4 mb-2 flex items-center gap-1.5 rounded-lg bg-sunken px-3 py-2 text-xs text-ink-faint"
		>
			{m["code.view.offline"]()}
		</div>
	{:else if failure || streamNotice}
		<div class="pointer-events-auto {s.ERROR} mx-4 mb-2">{failure ?? streamNotice}</div>
	{/if}
	{#if agent?.staleDeny}
		<!-- An earlier Deny is stuck in this session's stored rules (opencode
		     keeps them forever): subagents started from here have their first
		     turn refused. New sessions are clean. -->
		<div
			class="pointer-events-auto mx-4 mb-2 rounded-lg border border-warn/30 bg-warn-subtle px-3 py-2 text-xs text-warn"
			data-testid="stale-deny"
		>
			{m["code.view.stale_deny"]()}
		</div>
	{/if}
	{#if agent?.stalePolicy}
		<!-- A deny the machine's ceiling no longer imposes is stuck in this
		     session's stored rules: an earlier machine policy. -->
		<div
			class="pointer-events-auto mx-4 mb-2 rounded-lg border border-warn/30 bg-warn-subtle px-3 py-2 text-xs text-warn"
			data-testid="stale-policy"
		>
			{m["code.view.stale_policy"]()}
		</div>
	{/if}

	<!-- pointer-events-none: the message column paints at z-[-1] (its own
	     contract, see ChatMessageColumn), which places it behind this row's
	     own hit box — a plain flex row intercepted every click meant for the
	     composer, and the prompt box read as locked while the rest stayed
	     responsive. The column re-enables pointer events itself; the side
	     pane renders above and is not affected. -->
	<div class="pointer-events-none relative flex min-h-0 flex-1">
		<ChatMessageColumn
			{messages}
			{loading}
			{pending}
			historyPending={transcriptGate}
			{showPlaceholder}
			conversationKey="{deviceId}:{agentId}"
			conversationId={agentId}
			fileBaseUrl={attachmentUrl}
			onanswerElicitation={answerPermission}
			onScrollNearTop={requestPreviousPage}
			onretry={revertSupported &&
			!loading &&
			!cachedView &&
			shownState !== "running" &&
			shownState !== "waiting-permission"
				? onretry
				: undefined}
			{subagentFor}
			{subagentCard}
			presentedCard={presentedOffered && presentedStore ? presentedCard : undefined}
			messageActions={embedded ? undefined : messageActions}
			narrowPane={embedded}
			{messageActionsWhen}
			bind:this={column}
		>
			{#snippet head()}
				<!-- The older-transcript rows: nothing until the machine said
				     (historyMeta) whether older pages exist behind the newest
				     one. A short session's start reads as quietly as an old
				     galopin's whole snapshot — no marker at all there. -->
				{#if !transcriptGate && historyHasMore !== null}
					<div class="flex flex-col items-center py-1 text-center" aria-live="polite">
						{#if historyFetching}
							<p class="animate-pulse text-xs text-ink-muted">{m["code.view.loading_earlier"]()}</p>
						{:else if historyError}
							<p class="text-xs text-ink-muted">
								{m["code.view.earlier_failed"]()}
								<button
									type="button"
									class="underline underline-offset-2"
									onclick={requestPreviousPage}
								>
									{m["code.view.retry"]()}
								</button>
							</p>
						{:else if historyHasMore === false}
							<p class="text-xs text-ink-faint">{m["code.view.start"]()}</p>
						{/if}
					</div>
				{/if}
			{/snippet}
			{#snippet historyLoading()}
				<!-- The transcript's first snapshot is still folding (see
				     `historyPending`): message-shaped placeholders after the shared
				     delay, inside a box that always fills the pane, so the pane never
				     reads blank or as an empty session and nothing moves when the
				     turns arrive. -->
				<div class="h-full overflow-hidden" data-testid="transcript-loading">
					{#if transcriptSkeleton.visible}
						<SkeletonBusy region="transcript" label={m["code.view.loading_conversation"]()}>
							<SkeletonMessage user />
							<SkeletonMessage />
							<SkeletonMessage />
							<SkeletonMessage user />
							<SkeletonMessage />
							<SkeletonMessage />
						</SkeletonBusy>
					{/if}
				</div>
			{/snippet}
			{#snippet introduction()}
				<div class="flex h-full flex-col items-center justify-center gap-2 pb-24 text-center">
					{#if lockedElsewhere}
						<p class="max-w-xs text-sm text-ink" data-testid="session-locked">{lockedElsewhere}</p>
						<!-- The introduction sits in a layer the pointer passes through. -->
						<button type="button" class="{s.SECONDARY} pointer-events-auto" onclick={restartStream}>
							{m["code.view.retry"]()}
						</button>
					{:else}
						<LucideCodeXml class="size-10 text-ink-faint" />
						<p class="text-sm font-medium text-ink">{m["code.view.ready"]()}</p>
						<p class="max-w-xs text-xs text-ink-muted">
							{m["code.view.ready_detail"]()}
						</p>
					{/if}
				</div>
			{/snippet}
			{#snippet composer()}
				{#if streamEnded}
					<p
						class="pointer-events-auto mb-1 flex items-center gap-2 px-1 text-xs text-ink-muted"
						data-testid="agent-disconnected"
					>
						{m["code.view.disconnected"]()}
						<button
							type="button"
							class="underline underline-offset-2"
							onclick={() => (streamNonce += 1)}
						>
							{m["code.view.reconnect"]()}
						</button>
					</p>
				{/if}
				{#if askQuestion && !streamEnded}
					<AskQuestion
						conversationId={askQuestion.conversationId}
						request={askQuestion.request}
						onanswer={answerQuestion}
						draftKey={codeDraftKey(deviceId, agentId)}
						onclosed={(answer, key) => composerQuotes.add(key, answer)}
					/>
				{/if}
				<QueuedMessages
					{queued}
					oncancel={cancelQueued}
					filesLabel={(count) => m["chat.waiting.files"]({ count })}
				/>
				<AgentComposer
					compact={embedded}
					{deviceId}
					{agentId}
					{agent}
					permissionExceptions={permissionRules?.savedApprovals.length ?? 0}
					{autoApproval}
					device={codeDeviceList.devices.find((d) => d.id === deviceId)}
					{modes}
					{modesFailure}
					{models}
					{modelsFailure}
					{modelsHidden}
					onmodelsopen={() => void refreshModelList()}
					running={loading}
					{enrollmentExpired}
					offline={deviceOffline}
					onsend={handleSend}
					onstop={stopAgent}
					onchanged={() => void refreshAgent()}
					onpermissionchanged={() => {
						void refreshAgent(false);
						permissionsKey += 1;
					}}
					onreenroll={() => (showReenroll = true)}
					{usage}
					{lastCompaction}
					{usageSupported}
					{effortsSupported}
					{planSupported}
					{compactSupported}
					{revertSupported}
					{unrevertSupported}
					{steerSupported}
					onundo={openUndoConfirm}
					onnew={openNewAgentDialog}
					mimeTypes={filesSupported ? [...AGENT_ATTACHMENT_MIME_ALLOWLIST] : []}
					{modelIsMultimodal}
				/>
			{/snippet}
		</ChatMessageColumn>

		<!-- The chat's own artifact panel, for a page or document the agent showed -->
		{#if !embedded}
			<ArtifactPanel
				registry={presentedRegistry}
				fileRegistry={presentedFileRegistry}
				items={[]}
				fileUrlFor={presentedFileUrl}
				deleteOlder={presentedDeleteOlder}
				agentShare={presentedAgentShare}
				agentEdit={presentedEdit}
			/>
		{/if}

		{#if sidePane.open && sidePane.view === "tasks"}
			<SidePane label={m["code.view.tasks"]()} title={m["code.view.tasks"]()}>
				<CodeTasks plan={latestTasks} />
			</SidePane>
		{:else if sidePane.open && sidePane.view === "diff"}
			<SidePane label={m["code.view.changes_label"]()} title={m["code.view.changes"]()} expandable>
				{#snippet actions()}
					<button
						type="button"
						class="btn rounded-lg p-1.5 text-ink-faint hover:bg-hover hover:text-ink"
						onclick={() => (diffRefreshKey += 1)}
						disabled={diffLoading}
						aria-label={m["code.view.refresh_label"]()}
						title={m["code.view.refresh_title"]()}
					>
						<LucideRefreshCw class="size-4 {diffLoading ? 'animate-spin' : ''}" />
					</button>
				{/snippet}
				<AgentDiff
					{deviceId}
					{agentId}
					workspaceId={workspace?.id ?? workspaceId ?? null}
					messageId={reviewMessageId}
					refreshKey={diffRefreshKey}
					bind:loading={diffLoading}
					saveBlocked={fileSaveBlocked}
					deleteSupported={codeDeviceList.devices.find((d) => d.id === deviceId)?.machine
						?.capabilities.fileDelete === true}
					onask={askAbout}
				/>
			</SidePane>
		{:else if sidePane.open && sidePane.view === "files" && filesOffered && (workspace?.id ?? workspaceId)}
			<SidePane label={m["code.view.files_label"]()} title={m["code.view.files"]()} expandable>
				<CodeFiles
					{deviceId}
					workspaceId={(workspace?.id ?? workspaceId) as string}
					turnKey={filesTurnKey}
					writable={filesWritable}
					saveBlocked={fileSaveBlocked}
					onask={askAboutFile}
					downloadable={fileDownloadAllowed(codeDeviceList.devices.find((d) => d.id === deviceId))}
					folderDownloadable={folderDownloadAllowed(
						codeDeviceList.devices.find((d) => d.id === deviceId)
					)}
					uploadable={fileUploadAllowed(
						fileSaveBlocked,
						codeDeviceList.devices.find((d) => d.id === deviceId)
					)}
					searchable={fileSearchAllowed(codeDeviceList.devices.find((d) => d.id === deviceId))}
					watchable={fileWatchAllowed(codeDeviceList.devices.find((d) => d.id === deviceId))}
					gitCapable={gitAllowed(codeDeviceList.devices.find((d) => d.id === deviceId))}
				/>
			</SidePane>
		{:else if sidePane.open && sidePane.view === "terminal" && terminalOffered && !terminalVetoed && (workspace?.id ?? workspaceId)}
			<SidePane label={m["code.view.terminal"]()} title={m["code.view.terminal"]()}>
				<CodeTerminals {deviceId} workspaceId={(workspace?.id ?? workspaceId) as string} />
			</SidePane>
		{:else if sidePane.open && sidePane.view === "artifacts" && presentedOffered && presentedStore}
			<SidePane label={m["code.view.artifacts"]()} title={m["code.view.artifacts"]()}>
				<CodeArtifacts
					files={sessionFiles}
					store={presentedStore}
					pending={historyPending && !deviceOffline}
					partial={historyHasMore === true || (historyPending && deviceOffline)}
					offline={deviceOffline}
				/>
			</SidePane>
		{/if}
	</div>
</div>

{#if showReenroll}
	<!-- The same pairing dialog the sidebar's device pill opens (see
	     CodeNavTree). A re-enroll mints a fresh machine id (spec §3), so it
	     is a new pending row to confirm, not an update to this one — the
	     expired row here still needs revoking separately once the new
	     machine is up. -->
	<PairDeviceDialog
		onclose={() => (showReenroll = false)}
		onpaired={() => (showReenroll = false)}
	/>
{/if}

<OpenElsewhereDialog />

{#snippet restoreList()}
	{#if restore}
		{#if restore.status === "failed" && revertFilesSupported}
			<p class="mt-3 text-sm text-ink-muted">{m["code.view.files_restored"]()}</p>
		{/if}
		<p
			id="code-restore-files"
			class="mt-3 text-sm {restore.status === 'failed' ? 'text-danger' : 'text-ink-muted'}"
			aria-live="polite"
		>
			{#if restore.status === "loading"}
				{m["code.view.restore_loading"]()}
			{:else if restore.status === "failed"}
				{restore.error}
			{:else if restore.files.length === 0}
				{m["code.view.restore_none"]()}
			{:else}
				{m["code.view.restore_list"]()}
			{/if}
		</p>
		{#if restore.status === "ready" && restore.files.length > 0}
			<ul
				aria-labelledby="code-restore-files"
				class="mt-2 scrollbar-custom max-h-48 overflow-y-auto rounded-lg border border-line px-3 py-2 font-mono text-xs break-all text-ink"
			>
				{#each restore.files as file (file)}
					<li class="py-0.5">{file}</li>
				{/each}
			</ul>
		{/if}
	{/if}
{/snippet}

{#if rollback}
	<CodeConfirmDialog
		title={m["code.view.retry_title"]()}
		target={targetLabel(rollback)}
		message={m["code.view.retry_message"]({ files: rollback.files }).trim()}
		confirmLabel={m["code.view.retry_confirm"]()}
		busyLabel={m["code.view.rolling_back"]()}
		confirmDisabled={restore?.status === "loading"}
		onconfirm={confirmRollback}
		onclose={() => (rollback = null)}
	>
		{@render restoreList()}
	</CodeConfirmDialog>
{/if}

{#if undoTarget}
	<!-- /undo's confirmation: the transcript's own revert dialog, without the
	     re-send — the command undoes the last prompt and stops there. -->
	<CodeConfirmDialog
		title={m["code.view.undo_title"]()}
		target={targetLabel(undoTarget)}
		message={m["code.view.undo_message"]({ files: undoTarget.files }).trim()}
		confirmLabel={m["code.view.undo_confirm"]()}
		busyLabel={m["code.view.rolling_back"]()}
		confirmDisabled={restore?.status === "loading"}
		onconfirm={confirmUndo}
		onclose={() => (undoTarget = null)}
	>
		{@render restoreList()}
	</CodeConfirmDialog>
{/if}

{#if newAgentDialogOpen && workspace}
	<!-- /new's dialog: the same create flow the tree opens, scoped to this
	     agent's workspace. The callback copies the workspace out first — it
	     runs after the dialog's own state settles, when the {#if} guard no
	     longer narrows it. -->
	<AgentDialog
		{deviceId}
		{workspace}
		onclose={() => (newAgentDialogOpen = false)}
		oncreated={(created) => {
			const createdInto = workspace;
			newAgentDialogOpen = false;
			if (createdInto && embedded) {
				// Beside a chat the new session is followed here; the page address stays.
				sidePane.openAgentSession({
					deviceId,
					workspaceId: createdInto.id,
					sessionId: created.id,
					title: created.title,
				});
			} else if (createdInto) {
				void goto(`${base}/code?device=${deviceId}&ws=${createdInto.id}&agent=${created.id}`, {
					reset: false,
				});
			}
		}}
	/>
{/if}

{#if handoffFor && agent}
	{@const fallbackWorkspace = {
		id: agent.workspaceId,
		name: workspaceName || agent.workspaceId,
		path: agentCwd ?? "",
		// Unknown until the workspace list loads; the handoff dialog never offers
		// git-only actions, so false is the safe reading.
		isGitRepo: false,
	}}
	<HandoffDialog
		{deviceId}
		{agentId}
		agentTitle={agent.title}
		workspace={workspace ?? fallbackWorkspace}
		provider={agent.provider}
		modeId={agent.modeId}
		modelId={agent.modelId}
		uptoMessageId={handoffFor.machineMessageId}
		onclose={() => (handoffFor = null)}
		onhandoff={(result) => {
			const dest = `${base}/code?device=${result.deviceId}&ws=${result.agent.workspaceId}&agent=${result.agent.id}`;
			void goto(dest, { reset: false });
		}}
	/>
{/if}
