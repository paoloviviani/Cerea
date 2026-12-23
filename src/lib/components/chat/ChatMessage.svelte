<script lang="ts">
	import { base } from "#lib/utils/base.ts";
	import { peerTextOf } from "#lib/utils/peerEnvelope.ts";
	import {
		THINK_CLOSE,
		THINK_OPEN,
		thinkBlockPattern,
		thinkBlockWholePattern,
	} from "#lib/utils/thinkTags.ts";
	import { m } from "#lib/paraglide/messages.js";
	import type { Message } from "#lib/types/Message.ts";
	import { ToolResultStatus } from "#lib/types/Tool.ts";
	import { tick } from "svelte";
	import { finalAnswerAddition } from "#lib/utils/mergeFinalAnswer.ts";

	import CopyToClipBoardBtn from "../CopyToClipBoardBtn.svelte";
	import TurnInfo from "./TurnInfo.svelte";
	import LucideRotateCw from "~icons/lucide/rotate-cw";

	import LucidePen from "~icons/lucide/pen";
	import LucideMic from "~icons/lucide/mic";
	import LucideCopy from "~icons/lucide/copy";
	import LucideCheck from "~icons/lucide/check";
	import UploadedFile from "./UploadedFile.svelte";
	import ImageGroup from "./ImageGroup.svelte";

	import MarkdownRenderer from "./MarkdownRenderer.svelte";
	import OpenReasoningResults from "./OpenReasoningResults.svelte";
	import Alternatives from "./Alternatives.svelte";
	import MessageAvatar from "./MessageAvatar.svelte";
	import { requireAuthUser } from "#lib/utils/auth.ts";
	import ToolUpdate from "./ToolUpdate.svelte";
	import TurnWaitBanner from "./TurnWaitBanner.svelte";
	import SilenceNotice from "./SilenceNotice.svelte";
	import TurnFailedActions from "./TurnFailedActions.svelte";
	import EffortRefusedCard from "./EffortRefusedCard.svelte";
	import ProviderRefusedCard from "./ProviderRefusedCard.svelte";
	import { parseProviderRefusal, type ProviderRecovery } from "#lib/utils/providerCredit.ts";
	import { parseEffortRefusal, type ReasoningEffort } from "#lib/utils/reasoningEfforts.ts";
	import TurnFailedBanner from "./TurnFailedBanner.svelte";
	import {
		failedTurnReasonOf,
		loopStoppedOf,
		streamErrorOf,
		turnStateOf,
	} from "#lib/utils/generationState.ts";
	import TurnStoppedNote from "./TurnStoppedNote.svelte";
	import ToolCallsSummary from "./ToolCallsSummary.svelte";
	import ArtifactCard from "./ArtifactCard.svelte";
	import ElicitationForm from "./ElicitationForm.svelte";
	import ToolApprovalCard from "./ToolApprovalCard.svelte";
	import LucideBot from "~icons/lucide/bot";
	import { getCodeSessionLinks } from "#lib/utils/codeSessionLinks.ts";
	import CodeExecutionCard from "./CodeExecutionCard.svelte";
	import PlanCard from "./PlanCard.svelte";
	import SubAgentCard from "./SubAgentCard.svelte";
	import BrowseCard from "./BrowseCard.svelte";
	import MemoryCard from "./MemoryCard.svelte";
	import CompactionNote from "./CompactionNote.svelte";
	import BackgroundTaskCard from "./BackgroundTaskCard.svelte";
	import AgentSessionCard from "./AgentSessionCard.svelte";
	import ProducedFilesCard from "./ProducedFilesCard.svelte";
	import { isCodeRunKey } from "#lib/utils/execution/keys.ts";
	import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
	import {
		isMessageToolUpdate,
		isMessageToolCallUpdate,
		isMessageToolResultUpdate,
		isMessageToolErrorUpdate,
		isMessageElicitationRequestUpdate,
		isMessageElicitationResolvedUpdate,
		isMessageCodeExecutionRequestUpdate,
		isMessageCodeExecutionResolvedUpdate,
		isMessageCodeExecutionOutputsUpdate,
		isMessagePlanUpdate,
		isMessageSubAgentUpdate,
		isMessageBrowseUpdate,
		isMessageMemoryUpdate,
		isMessageCompactionUpdate,
		isMessageBackgroundTaskUpdate,
		isMessageAgentSessionUpdate,
	} from "#lib/utils/messageUpdates.ts";
	import {
		MessageUpdateType,
		MessageToolUpdateType,
		MessageCodeExecutionUpdateType,
		type MessageCodeExecutionOutputsUpdate,
		type MessageToolUpdate,
		type MessageToolDraftUpdate,
		type MessageElicitationResolvedUpdate,
		type MessageCodeExecutionRequestUpdate,
		type MessageCodeExecutionResolvedUpdate,
		type MessagePlanUpdate,
		type MessageSubAgentUpdate,
		type MessageBrowseUpdate,
		type MessageMemoryUpdate,
		type MessageBackgroundTaskUpdate,
		type MessageAgentSessionUpdate,
	} from "#lib/types/MessageUpdate.ts";
	import type { ElicitationAction, ElicitationRequestPayload } from "#lib/types/McpElicitation.ts";
	import type { CodeSubagentAnchor } from "#lib/types/CodeAgent.ts";
	import { presentedOfToolUpdates, type PresentedFile } from "#lib/utils/presentedFile.ts";
	import type { Snippet } from "svelte";
	import { page } from "$app/state";
	import { setMessageRunContext } from "#lib/utils/execution/messageContext.ts";
	import NestedToolCalls from "./NestedToolCalls.svelte";
	import { nestedToolUuids } from "#lib/utils/nestedToolCalls.ts";
	import {
		areCodeFencesInertByTool,
		isCodeExecutionDisabled,
	} from "#lib/utils/execution/codeExecutionDisabled.ts";
	import { getChatToolsOn } from "#lib/utils/execution/modelTools.ts";
	import { runFiles } from "#lib/stores/runFiles.svelte.ts";
	import ImageLightbox from "./ImageLightbox.svelte";
	import CollapsibleUserText from "./CollapsibleUserText.svelte";
	import { splitArtifactSegments, stripArtifacts } from "#lib/utils/artifacts.ts";
	import type { ArtifactOperation } from "#lib/utils/artifacts.ts";

	interface Props {
		message: Message;
		loading?: boolean;
		readOnly?: boolean;
		isTapped?: boolean;
		alternatives?: Message["id"][];
		editMsdgId?: Message["id"] | null;
		isLast?: boolean;
		/**
		 * Whether this message is the transcript's most recent failed turn
		 * (`lastFailedTurnId`): its failed-turn banner starts expanded, older
		 * ones start collapsed. The default keeps the open banner, so a caller
		 * that does not read the transcript's order keeps today's look.
		 */
		isLatestFailedTurn?: boolean;
		/**
		 * Regenerate / edit-with-content, when the caller owns a message tree to
		 * retry against. Surfaces whose messages are a replay of someone else's
		 * log (the coding-agent transcript) omit it, and the affordances that
		 * mutate the tree — retry, edit — are not offered.
		 */
		onretry?: (payload: {
			id: Message["id"];
			content?: string;
			/** Keep the failed turn's partial output and ask the model to go on. */
			continueFromPartial?: boolean;
		}) => void;
		onshowAlternateMsg?: (payload: { id: Message["id"] }) => void;
		/**
		 * The user's pick on the "provider refused this thinking level" card:
		 * switch the conversation to `level` and retry. Without it the card is
		 * not offered and the plain failure banner shows.
		 */
		onchangeeffort?: (payload: {
			id: Message["id"];
			level: ReasoningEffort;
			/** What the provider said it takes, so the menu can stop offering the rest. */
			expected: ReasoningEffort[];
		}) => void;
		/**
		 * Another model for a turn whose provider ran out of credit or refused the
		 * key: the composer picker's data and where a pick goes. Without it the
		 * plain failure banner shows.
		 */
		providerRecovery?: ProviderRecovery;
		/**
		 * Pluggable answer path for approval cards: when set, the agent-style
		 * approval (see ToolApprovalCard) answers through it instead of the
		 * conversation elicitation endpoint. Absent on chat routes, where the
		 * conversation id picks the channel.
		 */
		onanswerElicitation?: (
			request: ElicitationRequestPayload,
			action: ElicitationAction,
			/** Set only for the approval card's "Always allow" button. */
			scope?: "always"
		) => Promise<{ ok: boolean; error?: string }>;
		/**
		 * The coding-agent panel's subagent claim: when a tool call id names a
		 * subagent (the roster the panel polls on turn boundaries, or — before
		 * that pairing — a spawn tool call), the generic tool card gives way to
		 * the panel's subagent card, exactly as a Plan or Memory update
		 * supersedes the call that produced it. The card itself is the caller's
		 * snippet, so chat stays decoupled from the panel; without these props
		 * the transcript renders as it always has.
		 */
		subagentFor?: (callId: string) => CodeSubagentAnchor | undefined;
		subagentCard?: Snippet<[CodeSubagentAnchor]>;
		/**
		 * The coding-agent panel's card for a file the agent showed the user
		 * (`show_user`): a tool call whose result carries one gives way to this
		 * snippet, which renders the chat's own artifact / file card. Without it
		 * the call stays a plain tool row.
		 */
		presentedCard?: Snippet<[PresentedFile]>;
		/**
		 * Where the person's own attachments are served from (`UploadedFile`'s
		 * `fileBaseUrl`) — for a surface whose page path is not a
		 * conversation's. Unset, chat's page-relative `…/output` is used.
		 */
		fileBaseUrl?: string;
		/**
		 * Extra per-message actions in the assistant footer, next to Copy and
		 * Retry — the coding-agent panel's "Fork from here" (see `AgentView`).
		 * Absent, the footer is exactly what it always was; chat itself stays
		 * unchanged.
		 */
		messageActions?: Snippet<[Message]>;
		/**
		 * The caller's own visibility rule for `messageActions`, for a surface
		 * that decides from its own facts — the agent panel offers the fork on
		 * every message it can name on the machine's transcript, not only the
		 * one a turn's ending happened to land on (`utils/codeFork.ts`).
		 * Absent, the footer keeps the default reading: the message's own
		 * turn is done, the same completed state `turnStateOf` gives it.
		 */
		messageActionsWhen?: (message: Message) => boolean;
		/**
		 * Elicitation/question/wait-banner channel id, for a surface whose page
		 * path is not a conversation's (the coding-agent panel's agent id) — the
		 * user-question tool's registration key (`pendingQuestion`'s store) is
		 * this same id, so a panel passing its agent id here is what lets that
		 * card find the right agent instead of every one sharing chat's route
		 * fallback. Unset, chat's own `page.params.id` is used, as always.
		 */
		conversationId?: string;
	}

	let {
		message,
		loading = false,
		readOnly = false,
		isTapped = $bindable(false),
		alternatives = [],
		editMsdgId = $bindable(null),
		isLast = false,
		isLatestFailedTurn = true,
		onretry,
		onshowAlternateMsg,
		onchangeeffort,
		providerRecovery,
		onanswerElicitation,
		subagentFor,
		subagentCard,
		presentedCard,
		fileBaseUrl,
		messageActions,
		messageActionsWhen,
		conversationId,
	}: Props = $props();

	const sessionLinks = getCodeSessionLinks();
	const convId = $derived(conversationId ?? page.params.id ?? "");
	// The coding-agent transcript sets this (see AgentView/SubagentCard): its
	// python fences render as inert text, never auto-run.
	const codeExecutionDisabled = isCodeExecutionDisabled();
	// Fences are also only shown where `execute_code` is offered to the model
	// this conversation runs on (deployment flag and the model's tools switch).
	const toolsOn = getChatToolsOn();
	const codeAutorun = $derived(
		message.from === "assistant" && !codeExecutionDisabled && !areCodeFencesInertByTool(toolsOn())
	);

	// What a code block in this message needs to keep the files its run
	// produces. Writing is for the owner's own chat page only: never a share,
	// a read-only view, or the /code agent transcript (which reuses this
	// component for somebody else's log).
	setMessageRunContext({
		get conversationId() {
			return convId || undefined;
		},
		get messageId() {
			return message.id;
		},
		get canPersist() {
			return (
				message.from === "assistant" &&
				!readOnly &&
				(page.route.id ?? "").startsWith("/conversation/[id]") &&
				// While this message is still generating it carries a client-minted
				// id the server hasn't saved yet (see the run-files route's 409):
				// any record made now would just be refused. Not required for
				// correctness — CodeBlock's claim retries once the id swaps to the
				// server's — but skipping the doomed attempt avoids the round trip
				// and the noise of a request that can only ever fail.
				!(isLast && loading)
			);
		},
		storedFiles(runKey: string) {
			const stored = [...(message.updates ?? []), ...runFiles.for(message.id)].filter(
				(u) =>
					u.type === MessageUpdateType.CodeExecution &&
					u.subtype === MessageCodeExecutionUpdateType.Outputs &&
					u.runKey === runKey
			) as MessageCodeExecutionOutputsUpdate[];
			return stored.at(-1)?.files;
		},
	});

	let contentEl: HTMLElement | undefined = $state();
	let isCopied = $state(false);
	let isUserMsgCopied = $state(false);
	let userCopyTimeout: ReturnType<typeof setTimeout>;
	let messageWidth: number = $state(0);
	let messageInfoWidth: number = $state(0);
	let lightboxSrc: string | null = $state(null);

	function handleContentClick(e: MouseEvent) {
		const target = e.target as HTMLElement;
		if (target.tagName === "IMG" && target instanceof HTMLImageElement) {
			e.preventDefault();
			e.stopPropagation();
			lightboxSrc = target.src;
		}
	}

	function handleKeyDown(e: KeyboardEvent) {
		if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
			editFormEl?.requestSubmit();
		}
		if (e.key === "Escape") {
			editMsdgId = null;
		}
	}

	function handleCopy(event: ClipboardEvent) {
		if (!contentEl) return;

		const selection = window.getSelection();
		if (!selection || selection.isCollapsed) return;
		if (!selection.anchorNode || !selection.focusNode) return;

		const anchorInside = contentEl.contains(selection.anchorNode);
		const focusInside = contentEl.contains(selection.focusNode);
		if (!anchorInside && !focusInside) return;

		if (!event.clipboardData) return;

		const range = selection.getRangeAt(0);
		const wrapper = document.createElement("div");
		wrapper.appendChild(range.cloneContents());

		wrapper.querySelectorAll("[data-exclude-from-copy]").forEach((el) => {
			el.remove();
		});

		wrapper.querySelectorAll("*").forEach((el) => {
			el.removeAttribute("style");
			el.removeAttribute("class");
			el.removeAttribute("color");
			el.removeAttribute("bgcolor");
			el.removeAttribute("background");

			for (const attr of Array.from(el.attributes)) {
				if (attr.name === "id" || attr.name.startsWith("data-")) {
					el.removeAttribute(attr.name);
				}
			}
		});

		const html = wrapper.innerHTML;
		const text = wrapper.textContent ?? "";

		event.preventDefault();
		event.clipboardData.setData("text/html", html);
		event.clipboardData.setData("text/plain", text);
	}

	let editContentEl: HTMLTextAreaElement | undefined = $state();
	let editFormEl: HTMLFormElement | undefined = $state();

	// Zero-config reasoning autodetection: detect think blocks in content
	const THINK_BLOCK_REGEX = thinkBlockWholePattern("gi");

	// Strip think blocks and artifact tags for clipboard copy (always, regardless of detection)
	let contentWithoutThink = $derived.by(() =>
		stripArtifacts(message.content.replace(THINK_BLOCK_REGEX, "")).trim()
	);

	type ElicitationBlock = {
		type: "elicitation";
		request: ElicitationRequestPayload;
		expiresAt?: number;
		resolved?: MessageElicitationResolvedUpdate;
	};

	type CodeExecutionBlock = {
		type: "codeExecution";
		request: MessageCodeExecutionRequestUpdate;
		resolved?: MessageCodeExecutionResolvedUpdate;
		/** Calls the run made through its `tools` module (ADR 0141), shown folded under the card. */
		nested?: Array<{ uuid: string; updates: MessageToolUpdate[] }>;
	};

	type Block =
		| { type: "text"; content: string; partId?: string }
		| { type: "think"; content: string; closed: boolean }
		| { type: "tool"; uuid: string; updates: MessageToolUpdate[] }
		| { type: "artifact"; op: ArtifactOperation; opIndex: number }
		| ElicitationBlock
		| CodeExecutionBlock
		| { type: "plan"; update: MessagePlanUpdate }
		| {
				type: "delegate";
				uuid: string;
				update: MessageSubAgentUpdate | MessageBrowseUpdate;
				/** The delegate call's own frames: call, result, error. */
				updates: MessageToolUpdate[];
		  }
		| { type: "memory"; update: MessageMemoryUpdate }
		| { type: "backgroundTask"; update: MessageBackgroundTaskUpdate }
		| { type: "agentSession"; update: MessageAgentSessionUpdate }
		| { type: "files"; files: PersistedDeliverableRef[] }
		| {
				type: "subagent";
				uuid: string;
				anchor: CodeSubagentAnchor;
				/** The call's frames, kept so a reverted card can give them back. */
				updates: MessageToolUpdate[];
		  };

	type ToolBlock = Extract<Block, { type: "tool" }>;
	type ProcessBlock = Extract<Block, { type: "think" } | { type: "tool" }>;

	type RenderUnit =
		| { kind: "text"; content: string }
		| { kind: "group"; blocks: ProcessBlock[]; toolCount: number }
		| { kind: "artifact"; op: ArtifactOperation; opIndex: number }
		| ({ kind: "elicitation" } & Omit<ElicitationBlock, "type">)
		| ({ kind: "codeExecution" } & Omit<CodeExecutionBlock, "type">)
		| { kind: "plan"; update: MessagePlanUpdate }
		| {
				kind: "delegate";
				uuid: string;
				update: MessageSubAgentUpdate | MessageBrowseUpdate;
				updates: MessageToolUpdate[];
		  }
		| { kind: "memory"; update: MessageMemoryUpdate }
		| { kind: "backgroundTask"; update: MessageBackgroundTaskUpdate }
		| { kind: "agentSession"; update: MessageAgentSessionUpdate }
		| { kind: "files"; files: PersistedDeliverableRef[] }
		| { kind: "subagent"; uuid: string; anchor: CodeSubagentAnchor; updates: MessageToolUpdate[] }
		| { kind: "presented"; presented: PresentedFile; updates: MessageToolUpdate[] };

	// Expand any text block containing a think block into dedicated think blocks
	// so reasoning can be grouped/collapsed separately from the answer text.
	function expandThinkBlocks(input: Block[]): Block[] {
		const out: Block[] = [];
		for (const block of input) {
			if (block.type !== "text") {
				out.push(block);
				continue;
			}
			for (const part of block.content.split(THINK_BLOCK_REGEX)) {
				if (!part) continue;
				if (part.startsWith(THINK_OPEN)) {
					const closed = part.endsWith(THINK_CLOSE);
					out.push({
						type: "think",
						content: part.slice(THINK_OPEN.length, closed ? -THINK_CLOSE.length : undefined),
						closed,
					});
				} else if (part.trim().length > 0) {
					out.push({ type: "text", content: part });
				}
			}
		}
		return out;
	}

	// Replace inline <artifact> blocks in text with dedicated artifact blocks that
	// render as cards (content lives in the artifact panel). Streaming-safe:
	// partially received tags are hidden until complete.
	function expandArtifactBlocks(input: Block[]): Block[] {
		const out: Block[] = [];
		let opIndex = 0;
		for (const block of input) {
			if (block.type !== "text") {
				out.push(block);
				continue;
			}
			for (const segment of splitArtifactSegments(block.content)) {
				if (segment.type === "artifact") {
					out.push({ type: "artifact", op: segment.op, opIndex: opIndex++ });
				} else if (segment.content.length > 0) {
					out.push({ type: "text", content: segment.content });
				}
			}
		}
		return collapseConsecutiveArtifactOps(out);
	}

	// Models sometimes emit several back-to-back operations on the same artifact
	// (e.g. one update block per find/replace pair). Every op still becomes a
	// version in the registry, but showing a card per op clutters the chat —
	// keep only the last card of each consecutive run.
	function collapseConsecutiveArtifactOps(input: Block[]): Block[] {
		const out: Block[] = [];
		for (const block of input) {
			if (block.type === "artifact") {
				let i = out.length - 1;
				while (i >= 0) {
					const prior = out[i];
					if (prior.type === "text" && prior.content.trim().length === 0) {
						i -= 1;
						continue;
					}
					if (prior.type === "artifact" && prior.op.identifier === block.op.identifier) {
						// Drop the earlier card (and the whitespace between) — this
						// later op supersedes it.
						out.splice(i, out.length - i);
					}
					break;
				}
			}
			out.push(block);
		}
		return out;
	}

	// The live turn's park, rendered as a countdown from its ABSOLUTE deadline
	// (clock-skew corrected). Only the last message of the conversation can be
	// parked; earlier messages' turnState events are history, not liveness.
	let waitingState = $derived.by(() => {
		if (!isLast) return undefined;
		const state = turnStateOf(message);
		return state?.state === "waiting" && state.until !== undefined ? state : undefined;
	});

	// Why a failed turn died, shown on the turn itself. The machine's error
	// event frames the provider's own text (PROTOCOL.md §7); an empty reason
	// (an older galopin) renders nothing, which is today's look.
	let failedReason = $derived(failedTurnReasonOf(message));
	let loopStopped = $derived(loopStoppedOf(message));

	// The turn is only a question put to the user (`ask_user_question`, not yet
	// answered): the question card above the composer is the turn. An empty
	// "Used 1 tool" pill with copy/retry icons beside it only made the chat look
	// broken, so the message stays out of the thread until the answer arrives.
	let pendingAskOnly = $derived.by(() => {
		// Reasoning is not an answer: a turn that only thought aloud before asking
		// still has nothing to show beside the card.
		if (!isLast || message.content?.replace(thinkBlockPattern("g"), "").trim()) return false;
		const updates = message.updates ?? [];
		const calls = updates.filter(isMessageToolCallUpdate);
		const asks = calls.filter((u) => u.call.name === "ask_user_question");
		if (asks.length === 0 || asks.length !== calls.length) return false;
		const settled = new Set(
			updates
				.filter((u) => isMessageToolResultUpdate(u) || isMessageToolErrorUpdate(u))
				.map((u) => u.uuid)
		);
		// An answered question resolves its elicitation before the tool result lands.
		const resolved = new Set(
			updates.filter(isMessageElicitationResolvedUpdate).map((u) => u.elicitationId)
		);
		let anyAnswered = false;
		for (const u of updates) {
			if (isMessageElicitationRequestUpdate(u) && resolved.has(u.request.elicitationId)) {
				if (u.toolUuid) settled.add(u.toolUuid);
				else anyAnswered = true;
			}
		}
		return !anyAnswered && asks.some((u) => !settled.has(u.uuid));
	});

	// Not a block of the answer: it sits above it, so it never splits the text or folds into the
	// tool summary.
	let compaction = $derived(message.updates?.findLast(isMessageCompactionUpdate));

	let blocks = $derived.by(() => {
		const updates = message.updates ?? [];
		const res: Block[] = [];
		const hasTools = updates.some(isMessageToolUpdate);
		let contentCursor = 0;
		let sawFinalAnswer = false;

		// Fast path: no tool updates at all
		if (!hasTools && updates.length === 0) {
			return expandArtifactBlocks(
				expandThinkBlocks(
					message.content ? [{ type: "text" as const, content: message.content }] : []
				)
			);
		}

		// The `execute_code` tool call a code-execution card stands for: the
		// card IS the call, so its generic "Used tool" row is not drawn.
		// Requests carry the call's uuid; older stored ones are paired with
		// the nearest unclaimed `execute_code` call before them.
		const codeToolUuids = new Set<string>();
		{
			const unclaimed: string[] = [];
			for (const update of updates) {
				if (isMessageToolCallUpdate(update) && update.call.name === "execute_code") {
					unclaimed.push(update.uuid);
				} else if (isMessageCodeExecutionRequestUpdate(update)) {
					const uuid = update.toolUuid ?? unclaimed.at(-1);
					if (uuid) {
						codeToolUuids.add(uuid);
						const i = unclaimed.indexOf(uuid);
						if (i !== -1) unclaimed.splice(i, 1);
					}
				}
			}
		}

		// Calls a code run made through its `tools` module belong to its card, not to rows of their own.
		const nestedUuids = nestedToolUuids(updates);
		const nestedByParent = new Map<string, Map<string, MessageToolUpdate[]>>();
		const parentOf = new Map<string, string>();
		for (const update of updates) {
			if (!isMessageToolUpdate(update) || !nestedUuids.has(update.uuid)) continue;
			if (isMessageToolCallUpdate(update) && update.parentUuid) {
				parentOf.set(update.uuid, update.parentUuid);
			}
			const parent = parentOf.get(update.uuid);
			if (!parent) continue;
			const children = nestedByParent.get(parent) ?? new Map<string, MessageToolUpdate[]>();
			children.set(update.uuid, [...(children.get(update.uuid) ?? []), update]);
			nestedByParent.set(parent, children);
		}

		for (const update of updates) {
			if (isMessageToolUpdate(update) && nestedUuids.has(update.uuid)) continue;
			if (
				isMessageToolUpdate(update) &&
				codeToolUuids.has(update.uuid) &&
				!isMessageToolErrorUpdate(update)
			) {
				continue;
			}
			if (update.type === MessageUpdateType.Stream) {
				const token =
					typeof update.token === "string" && update.token.length > 0 ? update.token : null;
				const len = token !== null ? token.length : (update.len ?? 0);
				const chunk =
					token ??
					(message.content ? message.content.slice(contentCursor, contentCursor + len) : "");
				contentCursor += len;
				if (!chunk) continue;
				const last = res.at(-1);
				// A part's text keeps growing in ITS block when a row (a permission
				// card, a tool) landed after it: the row stays below the text
				// instead of cutting it in two, which would split an inline code
				// span or a list across two markdown renders.
				const sameText = update.partId
					? res.findLast((b) => b.type === "text" && b.partId === update.partId)
					: undefined;
				const target = sameText ?? (last?.type === "text" ? last : undefined);
				if (target?.type === "text") {
					target.content += chunk;
					if (update.partId) target.partId = update.partId;
				} else res.push({ type: "text" as const, content: chunk, partId: update.partId });
			} else if (isMessageToolUpdate(update)) {
				// A sub-agent's own call frames (its result, its error) belong to
				// its card, not to a generic tool row.
				const delegateOwner = res.find(
					(b): b is Extract<Block, { type: "delegate" }> =>
						b.type === "delegate" && b.uuid === update.uuid
				);
				if (delegateOwner) {
					delegateOwner.updates.push(update);
					continue;
				}
				// The panel's subagent claim, decided per frame — the roster can
				// pair (or unname) a call between commits, and the builder reruns
				// from scratch, so the decision must be a pure function of the
				// frames seen so far:
				// - a call frame with a claim becomes the dedicated subagent card,
				//   and the generic tool card never forms for that uuid;
				// - a closing frame keeps the card only while the polled roster
				//   backs it — a call that closed unpaired gives the row back to
				//   the generic card, so a spawn the daemon never tracked does not
				//   read as a subagent stuck running forever.
				if (subagentFor) {
					const anchor = subagentFor(update.uuid);
					const subagentBlock = res.find(
						(b): b is Extract<Block, { type: "subagent" }> =>
							b.type === "subagent" && b.uuid === update.uuid
					);
					if (update.subtype === MessageToolUpdateType.Call) {
						if (anchor) {
							if (subagentBlock) {
								subagentBlock.anchor = anchor;
								subagentBlock.updates.push(update);
							} else {
								res.push({
									type: "subagent" as const,
									uuid: update.uuid,
									anchor,
									updates: [update],
								});
							}
							continue;
						}
					} else if (subagentBlock) {
						if (anchor?.subagent) {
							subagentBlock.updates.push(update);
							continue;
						}
						// Closed without a polled record: the row goes back to the
						// generic card, with every frame it swallowed.
						res.splice(res.indexOf(subagentBlock), 1);
						res.push({
							type: "tool" as const,
							uuid: update.uuid,
							updates: [...subagentBlock.updates, update],
						});
						continue;
					} else if (anchor?.subagent) {
						res.push({
							type: "subagent" as const,
							uuid: update.uuid,
							anchor,
							updates: [update],
						});
						continue;
					}
				}
				const existingBlock = res.find(
					(b): b is ToolBlock => b.type === "tool" && b.uuid === update.uuid
				);
				if (existingBlock) {
					existingBlock.updates.push(update);
				} else {
					res.push({ type: "tool" as const, uuid: update.uuid, updates: [update] });
				}
			} else if (isMessageElicitationRequestUpdate(update)) {
				res.push({
					type: "elicitation" as const,
					request: update.request,
					expiresAt: update.expiresAt,
				});
			} else if (isMessageElicitationResolvedUpdate(update)) {
				// Settles the existing block rather than adding one.
				const target = res.find(
					(b): b is ElicitationBlock =>
						b.type === "elicitation" && b.request.elicitationId === update.elicitationId
				);
				if (target) target.resolved = update;
			} else if (isMessageCodeExecutionRequestUpdate(update)) {
				res.push({
					type: "codeExecution" as const,
					request: update,
				});
			} else if (isMessageCodeExecutionResolvedUpdate(update)) {
				// Settles the existing card rather than adding one.
				const codeTarget = res.find(
					(b): b is CodeExecutionBlock =>
						b.type === "codeExecution" && b.request.executionId === update.executionId
				);
				if (codeTarget) codeTarget.resolved = update;
			} else if (isMessageCodeExecutionOutputsUpdate(update) && !isCodeRunKey(update.runKey)) {
				// Files a tool produced with no code block to find them by key
				// (a convert_document PDF) render here, where the tool ran.
				if (update.files.length > 0) res.push({ type: "files", files: update.files });
			} else if (isMessagePlanUpdate(update)) {
				// One live card per message: a later update supersedes the earlier card and
				// takes its stream position, and the generic tool card for the same call
				// gives way to the dedicated one (a failed call emits no Plan update, so
				// its error card survives).
				const toolIdx = res.findIndex((b) => b.type === "tool" && b.uuid === update.uuid);
				if (toolIdx !== -1) res.splice(toolIdx, 1);
				const planIdx = res.findIndex((b) => b.type === "plan");
				if (planIdx !== -1) res.splice(planIdx, 1);
				// The agent's task plan is placed after the walk (below), not here.
				res.push({ type: "plan", update });
			} else if (isMessageSubAgentUpdate(update) || isMessageBrowseUpdate(update)) {
				// One card per sub-agent, each state replacing the last for the
				// same call. The generic tool row the call opened with gives way
				// to it (a call that failed before it started has no such update,
				// so its error row survives), and its frames move into the card.
				const existing = res.find(
					(b): b is Extract<Block, { type: "delegate" }> =>
						b.type === "delegate" && b.uuid === update.uuid
				);
				if (existing) {
					existing.update = update;
				} else {
					const toolIdx = res.findIndex((b) => b.type === "tool" && b.uuid === update.uuid);
					const absorbed = toolIdx !== -1 ? (res.splice(toolIdx, 1)[0] as ToolBlock).updates : [];
					res.push({ type: "delegate", uuid: update.uuid, update, updates: absorbed });
				}
			} else if (isMessageMemoryUpdate(update)) {
				// Unlike a plan, memory writes accumulate: two facts remembered in
				// one turn are two things that happened and two things to undo,
				// so each keeps its own card. The generic tool card for the same
				// call gives way to it, exactly as the plan's does.
				const memoryToolIdx = res.findIndex((b) => b.type === "tool" && b.uuid === update.uuid);
				if (memoryToolIdx !== -1) res.splice(memoryToolIdx, 1);
				res.push({ type: "memory", update });
			} else if (isMessageBackgroundTaskUpdate(update)) {
				// A background subagent's marker accumulates like memory, never
				// folded: each child keeps its own row, and the generic tool
				// card for the spawning call stays — the marker names the
				// lifecycle, the tool card the call.
				res.push({ type: "backgroundTask", update });
			} else if (isMessageAgentSessionUpdate(update)) {
				// One card per start or prompt, in order, never folded: the
				// session it names is the work the turn did (ADR 0106).
				res.push({ type: "agentSession", update });
			} else if (update.type === MessageUpdateType.FinalAnswer) {
				sawFinalAnswer = true;
				const finalText = update.text ?? "";
				const currentText = res
					.filter((b) => b.type === "text")
					.map((b) => (b as { type: "text"; content: string }).content)
					.join("");

				// Same rules as the stored content (mergeFinalAnswerContent), so a
				// whitespace-only difference — the paragraph break the server puts
				// at each step after a tool — cannot render the answer twice.
				const addedText = finalAnswerAddition(currentText, finalText);

				if (addedText) {
					const last = res.at(-1);
					if (last?.type === "text") {
						last.content += addedText;
					} else {
						res.push({ type: "text" as const, content: addedText });
					}
				}
			}
		}

		for (const block of res) {
			if (block.type !== "codeExecution" || !block.request.toolUuid) continue;
			const children = nestedByParent.get(block.request.toolUuid);
			if (children) {
				block.nested = [...children].map(([uuid, frames]) => ({ uuid, updates: frames }));
			}
		}

		// If content remains unmatched (e.g., persisted stream markers), append the remainder
		// Skip when a FinalAnswer already provided the authoritative text.
		if (!sawFinalAnswer && message.content && contentCursor < message.content.length) {
			const remaining = message.content.slice(contentCursor);
			if (remaining.length > 0) {
				const last = res.at(-1);
				if (last?.type === "text") last.content += remaining;
				else res.push({ type: "text" as const, content: remaining });
			}
		} else if (!res.some((b) => b.type === "text") && message.content) {
			// Fallback: no text produced at all
			res.push({ type: "text" as const, content: message.content });
		}

		// The coding agent's task plan (opencode's todo list) never renders as a
		// card: it is state the Tasks pane reads from the transcript (latestPlan),
		// redundant as a card under the answer. The todowrite tool call it came
		// from stays in the "Used N tools" group. A chat plan (the plan tool,
		// keyed by its call id) keeps its card and its stream position.
		return expandArtifactBlocks(expandThinkBlocks(res)).filter(
			(b) => !(b.type === "plan" && b.update.uuid.startsWith("agent-plan"))
		);
	});

	/** Whether a tool call's result carries images (a screenshot, a rendered
	 * page): image blocks under an output's `content`, as the agent timeline
	 * and MCP tools send them. */
	function toolShowsImages(block: ToolBlock): boolean {
		return block.updates.some(
			(update) =>
				isMessageToolResultUpdate(update) &&
				update.result.status === ToolResultStatus.Success &&
				update.result.outputs.some((output) => {
					const content = (output as { content?: unknown }).content;
					return (
						Array.isArray(content) &&
						content.some(
							(item) =>
								typeof item === "object" &&
								item !== null &&
								(item as { type?: unknown }).type === "image"
						)
					);
				})
		);
	}

	/** The file a show_user call showed, only where the view has a card for it. */
	function toolPresented(block: ToolBlock): PresentedFile | undefined {
		return presentedCard ? presentedOfToolUpdates(block.updates) : undefined;
	}

	// Coalesce consecutive process blocks (thinking + tools) into groups so they can
	// collapse into a single "Used N tools" / "Thought" summary. Text passes through.
	let renderUnits = $derived.by(() => {
		const units: RenderUnit[] = [];
		let current: ProcessBlock[] | null = null;
		const flush = () => {
			if (current && current.length) {
				const toolCount = current.filter((b) => b.type === "tool").length;
				units.push({ kind: "group", blocks: current, toolCount });
			}
			current = null;
		};
		for (const block of blocks) {
			const shown = block.type === "tool" ? toolPresented(block) : undefined;
			if (block.type === "tool" && shown) {
				// Never folded: what the agent chose to show the user is the answer.
				flush();
				units.push({ kind: "presented", presented: shown, updates: block.updates });
			} else if (block.type === "tool" && toolShowsImages(block)) {
				// Never folded either: a screenshot a tool took is something the
				// person comes back to look for, and behind "Used N tools" it
				// could only be found by opening every group. A lone tool card
				// keeps its image strip even when collapsed.
				flush();
				units.push({ kind: "group", blocks: [block], toolCount: 1 });
			} else if (block.type === "think" || block.type === "tool") {
				(current ??= []).push(block);
			} else if (block.type === "artifact") {
				flush();
				units.push({ kind: "artifact", op: block.op, opIndex: block.opIndex });
			} else if (block.type === "elicitation") {
				// Never folded into the collapsible summary: the user has to be able to act on it.
				flush();
				units.push({
					kind: "elicitation",
					request: block.request,
					expiresAt: block.expiresAt,
					resolved: block.resolved,
				});
			} else if (block.type === "codeExecution") {
				// Never folded into the collapsible summary: the run happens here.
				flush();
				units.push({
					kind: "codeExecution",
					request: block.request,
					resolved: block.resolved,
					nested: block.nested,
				});
			} else if (block.type === "plan") {
				// Never folded into the collapsible summary: the plan stays visible.
				flush();
				units.push({ kind: "plan", update: block.update });
			} else if (block.type === "delegate") {
				// Never folded either: what a sub-agent found is the content of
				// the turn, and its card carries the live status line.
				flush();
				units.push({
					kind: "delegate",
					uuid: block.uuid,
					update: block.update,
					updates: block.updates,
				});
			} else if (block.type === "memory") {
				// Never folded either: a write to something that outlives the
				// conversation must not end up behind a "3 steps" disclosure, or
				// the undo is only found by people who go looking for it.
				flush();
				units.push({ kind: "memory", update: block.update });
			} else if (block.type === "backgroundTask") {
				// Never folded either: a background child's status has to stay
				// readable after the turn ends — that is the whole point of
				// the marker.
				flush();
				units.push({ kind: "backgroundTask", update: block.update });
			} else if (block.type === "agentSession") {
				flush();
				units.push({ kind: "agentSession", update: block.update });
			} else if (block.type === "files") {
				// Never folded either: the file is the answer to what was asked.
				flush();
				units.push({ kind: "files", files: block.files });
			} else if (block.type === "subagent") {
				// Never folded into the summary either: a subagent's status has
				// to stay readable after the turn ends — that is the whole point
				// of tracking it to a terminal state.
				flush();
				units.push({
					kind: "subagent",
					uuid: block.uuid,
					anchor: block.anchor,
					updates: block.updates,
				});
			} else {
				flush();
				units.push({ kind: "text", content: block.content });
			}
		}
		flush();
		return units;
	});

	/** The turn is parked on a question or approval nobody has answered: nothing is
	 * moving, so the ridge loader (which loops and fades, and reads as a stray dash
	 * mid-cycle) is not drawn under the card. */
	let waitingOnUser = $derived.by(() => {
		const last = blocks.at(-1);
		// A request the reviewer is still deciding is no card yet: the turn is not parked on the user.
		return last?.type === "elicitation" && !last.resolved && !last.request.reviewing;
	});
	/** Reasoning, a running tool and growing text animate; a finished tool, a
	 * settled question and a terminal subagent do not. A subagent still
	 * running — polled or merely unpaired — keeps the shimmer. */
	let trailingBlockShowsProgress = $derived.by(() => {
		const last = blocks.at(-1);
		if (!last) return false;
		if (last.type === "think") return !last.closed;
		if (last.type === "tool") {
			return !last.updates.some(
				(update) => isMessageToolResultUpdate(update) || isMessageToolErrorUpdate(update)
			);
		}
		if (last.type === "delegate") {
			return (
				last.update.status === "running" &&
				!last.updates.some(
					(update) => isMessageToolResultUpdate(update) || isMessageToolErrorUpdate(update)
				)
			);
		}
		if (last.type === "subagent") {
			return !last.anchor.subagent || last.anchor.subagent.status === "running";
		}
		if (last.type === "backgroundTask") {
			return last.update.state === "running";
		}
		// Text is not progress: a model can stream a line and then go quiet for minutes
		// (a tool call being generated), so the ridge trails text while the turn runs.
		return false;
	});

	// The call being written right now ("Writing <tool>… N KB"): the latest progress
	// update of the live message, gone once the call is announced.
	let silent = $state(false);
	let toolDraft = $derived.by(() => {
		if (!isLast || !loading) return undefined;
		let latest: MessageToolDraftUpdate | undefined;
		for (const u of message.updates ?? []) {
			if (u.type === MessageUpdateType.ToolDraft) latest = u;
		}
		return latest;
	});

	// A streaming turn with process blocks renders them flat for its whole
	// duration — mid-turn narration between tool rounds must not regroup the
	// rows into the collapsed summary, or every new round visibly "re-expands"
	// them. The nested summary takes over only once the turn is over.
	// Nothing to show yet but the progress mark: no bubble around it.
	let awaitingFirstContent = $derived(
		isLast && loading && blocks.length === 0 && !message.files?.length
	);
	// A turn that died on the stream with nothing to show (a spent quota, say):
	// no empty bubble, just the reason, where the answer would have been.
	let streamError = $derived(failedReason ? undefined : streamErrorOf(message));
	// A provider turning down the thinking level gets its own card, with a way out.
	let effortRefusal = $derived(parseEffortRefusal(streamError));
	// So does one whose provider ran out of credit, or refused the key: Retry alone fails again.
	let providerRefusal = $derived(parseProviderRefusal(failedReason ?? streamError));
	let errorOnly = $derived(
		!!streamError && !loading && blocks.length === 0 && !message.content && !message.files?.length
	);
	// Which Thinking blocks the reader has opened, by position in `blocks`. The
	// streaming branch and the finished-turn branch mount separate blocks, so
	// without this one an expanded block snapped shut when the turn ended.
	let thinkingOpen = $state<Record<number, boolean>>({});
	// A turn parked on an approval or a question stops streaming while its card is open. The nested
	// summary mounts the card again, and a remount between a click's press and release drops that
	// click (no `click` event fires), so the user's "Allow once" or option does nothing. A question
	// is worse: its form registers the composer's card on mount and withdraws it on unmount, so a
	// remount also tears the composer card down (C170). The card stays where it is until answered.
	let hasOpenToolApproval = $derived(
		blocks.some(
			(block) =>
				block.type === "elicitation" &&
				!block.resolved &&
				!block.request.reviewing &&
				(!!block.request.toolApproval || block.request.source === "assistant")
		)
	);
	let isProcessStreaming = $derived.by(() => {
		if (!isLast || !(loading || hasOpenToolApproval)) return false;
		return blocks.some(
			(block) =>
				block.type === "think" ||
				block.type === "tool" ||
				block.type === "elicitation" ||
				block.type === "plan" ||
				block.type === "delegate" ||
				block.type === "memory" ||
				block.type === "backgroundTask" ||
				block.type === "agentSession" ||
				block.type === "subagent"
		);
	});

	$effect(() => {
		if (isCopied) {
			setTimeout(() => {
				isCopied = false;
			}, 1000);
		}
	});

	// Tailwind's `prose` resets font-size to 1rem while the app shell uses
	// `text-smd` (1rem); re-applying it here keeps answer text — and every
	// em-scaled child (code, pre, lists, tables, KaTeX) — in line with the rest
	// of the UI. Single source for both the streaming and final render branches.
	const proseClasses =
		"prose max-w-none text-smd dark:prose-invert prose-headings:font-semibold prose-headings:tracking-tight prose-h1:text-[1.25rem] prose-h2:text-[1.125rem] prose-h3:text-[1.0625rem] prose-pre:bg-gray-800 prose-img:my-0 prose-img:cursor-pointer prose-img:rounded-lg dark:prose-pre:bg-gray-900";

	let editMode = $derived(editMsdgId === message.id);
	$effect(() => {
		if (editMode) {
			tick();
			if (editContentEl) {
				editContentEl.value = message.content;
				// preventScroll: a bare focus() makes the browser reveal-scroll
				// the chat container, which the scroll controller would have to
				// classify as user input (and could misread as a re-pin). The
				// textarea replaces the message the user just clicked, so it is
				// already in view.
				editContentEl?.focus({ preventScroll: true });
			}
		}
	});
</script>

{#if message.from === "assistant" && pendingAskOnly}
	<!-- Held back while the question card is open: see pendingAskOnly. The form
	     itself stays mounted (it draws nothing while the composer shows the card)
	     because it is what registers the question the composer draws. -->
	{#each blocks as block, i (i)}
		{#if block.type === "elicitation"}
			<ElicitationForm
				conversationId={convId}
				request={block.request}
				expiresAt={block.expiresAt}
				resolved={block.resolved}
			/>
		{/if}
	{/each}
{:else if message.from === "assistant"}
	<div
		bind:offsetWidth={messageWidth}
		class="group relative -mb-4 flex w-fit max-w-full items-start justify-start gap-4 pb-4 leading-relaxed max-sm:mb-1 {message.routerMetadata &&
		messageInfoWidth >= messageWidth
			? 'mb-1'
			: ''}"
		data-message-id={message.id}
		data-message-role="assistant"
		role="presentation"
		onclick={() => (isTapped = !isTapped)}
		onkeydown={() => (isTapped = !isTapped)}
	>
		<!-- No avatar column: the answer takes the row's whole width, as it
		     always did on a phone. The mountain mark is the progress signal
		     instead — alone while nothing has arrived yet, then inline where the
		     three dots used to be. -->
		<div
			class="relative flex min-w-[60px] flex-col gap-3 wrap-break-word text-ink prose-pre:my-2 {awaitingFirstContent ||
			errorOnly
				? 'py-2.5'
				: 'py-1'}"
		>
			{#if message.files?.length}
				<ImageGroup class="flex h-fit flex-wrap gap-x-5 gap-y-2">
					{#each message.files as file (file.value)}
						<UploadedFile {file} canClose={false} />
					{/each}
				</ImageGroup>
			{/if}

			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<!-- svelte-ignore a11y_click_events_have_key_events -->
			<div bind:this={contentEl} oncopy={handleCopy} onclick={handleContentClick}>
				{#if compaction}
					<div data-exclude-from-copy>
						<CompactionNote update={compaction} loading={isLast && loading} />
					</div>
				{/if}
				{#if isLast && loading && blocks.length === 0}
					<MessageAvatar animating classNames="loading inline-block h-4 w-auto select-none" />
				{/if}
				{#if isProcessStreaming}
					<!-- A streaming turn that used thinking / tools: every block renders flat
					     and inline until the turn ends, then the nested summary takes over. -->
					{#each blocks as block, blockIndex (block.type === "tool" ? `tool-${block.uuid}-${blockIndex}` : block.type === "plan" ? `plan-${block.update.version}` : block.type === "delegate" ? `delegate-${block.uuid}` : block.type === "subagent" ? `subagent-${block.uuid}` : block.type === "backgroundTask" ? `background-${block.update.taskId}-${block.update.state}` : `block-${blockIndex}`)}
						{#if block.type === "text"}
							{#if block.content.trim().length > 0}
								<div class={proseClasses}>
									<MarkdownRenderer
										content={block.content}
										loading={isLast && loading}
										autorun={codeAutorun}
									/>
								</div>
							{/if}
						{:else if block.type === "artifact"}
							<ArtifactCard op={block.op} messageId={message.id} opIndex={block.opIndex} />
						{:else if block.type === "elicitation"}
							<div data-exclude-from-copy>
								{#if block.request.toolApproval}
									<ToolApprovalCard
										conversationId={convId}
										request={block.request}
										expiresAt={block.expiresAt}
										resolved={block.resolved}
										onanswer={onanswerElicitation
											? (action, scope) => onanswerElicitation(block.request, action, scope)
											: undefined}
									/>
								{:else}
									<ElicitationForm
										conversationId={convId}
										request={block.request}
										expiresAt={block.expiresAt}
										resolved={block.resolved}
									/>
								{/if}
							</div>
						{:else if block.type === "codeExecution"}
							<div data-exclude-from-copy>
								<CodeExecutionCard
									conversationId={convId}
									request={block.request}
									resolved={block.resolved}
								/>
								{#if block.nested?.length}
									<NestedToolCalls calls={block.nested} loading={isLast && loading} />
								{/if}
							</div>
						{:else if block.type === "plan"}
							<div data-exclude-from-copy>
								<PlanCard update={block.update} />
							</div>
						{:else if block.type === "delegate"}
							<div data-exclude-from-copy>
								{#if block.update.type === MessageUpdateType.Browse}
									<BrowseCard
										update={block.update}
										tool={block.updates}
										loading={isLast && loading}
									/>
								{:else}
									<SubAgentCard
										update={block.update}
										tool={block.updates}
										loading={isLast && loading}
									/>
								{/if}
							</div>
						{:else if block.type === "memory"}
							<div data-exclude-from-copy>
								<MemoryCard update={block.update} />
							</div>
						{:else if block.type === "backgroundTask"}
							<div data-exclude-from-copy>
								<BackgroundTaskCard update={block.update} />
							</div>
						{:else if block.type === "agentSession"}
							<div data-exclude-from-copy>
								<AgentSessionCard update={block.update} />
							</div>
						{:else if block.type === "files"}
							<div data-exclude-from-copy>
								<ProducedFilesCard conversationId={convId} files={block.files} />
							</div>
						{:else if block.type === "tool" && presentedCard && toolPresented(block)}
							{@const presented = toolPresented(block)}
							<div data-exclude-from-copy>
								{#if presented}{@render presentedCard(presented)}{/if}
							</div>
						{:else if block.type === "subagent"}
							<div data-exclude-from-copy>
								{#if subagentCard}
									{@render subagentCard(block.anchor)}
								{:else}
									<!-- Defensive: a caller that claims subagents without
									     supplying their card falls back to the generic
									     row rather than losing the call. -->
									<ToolUpdate tool={block.updates} {loading} />
								{/if}
							</div>
						{:else}
							<div data-exclude-from-copy class="not-last:mb-1 has-[+.prose]:mb-2! [.prose+&]:mt-3">
								{#if block.type === "think"}
									<!-- Only the trailing block can still be streaming: an earlier
									     unclosed think is a stream artifact (e.g. a lost close marker)
									     and must not keep shimmering or re-expanding on every render. -->
									<OpenReasoningResults
										content={block.content}
										loading={isLast && loading && !block.closed && blockIndex === blocks.length - 1}
										bind:open={thinkingOpen[blockIndex]}
									/>
								{:else}
									<ToolUpdate tool={block.updates} {loading} />
								{/if}
							</div>
						{/if}
					{/each}
					{#if !trailingBlockShowsProgress && !waitingOnUser}
						<MessageAvatar
							animating
							classNames="loading mt-1 inline-block h-3 md:h-4 w-auto select-none"
						/>
					{/if}
				{:else}
					<!-- Answer started or generation finished: nest the process blocks. -->
					{#each renderUnits as unit, unitIndex (unit.kind === "plan" ? `plan-${unit.update.version}` : unit.kind === "delegate" ? `delegate-${unit.uuid}` : unit.kind === "subagent" ? `subagent-${unit.uuid}` : unit.kind === "backgroundTask" ? `background-${unit.update.taskId}-${unit.update.state}` : `${unit.kind}-${unitIndex}`)}
						{#if unit.kind === "text"}
							{#if isLast && loading && unit.content.length === 0}
								<MessageAvatar
									animating
									classNames="loading inline-block h-3 md:h-4 w-auto select-none"
								/>
							{:else if unit.content.trim().length > 0}
								<div class={proseClasses}>
									<MarkdownRenderer
										content={unit.content}
										loading={isLast && loading}
										autorun={codeAutorun}
									/>
								</div>
							{/if}
						{:else if unit.kind === "artifact"}
							<ArtifactCard op={unit.op} messageId={message.id} opIndex={unit.opIndex} />
						{:else if unit.kind === "elicitation"}
							<div data-exclude-from-copy>
								{#if unit.request.toolApproval}
									<ToolApprovalCard
										conversationId={convId}
										request={unit.request}
										expiresAt={unit.expiresAt}
										resolved={unit.resolved}
										onanswer={onanswerElicitation
											? (action, scope) => onanswerElicitation(unit.request, action, scope)
											: undefined}
									/>
								{:else}
									<ElicitationForm
										conversationId={convId}
										request={unit.request}
										expiresAt={unit.expiresAt}
										resolved={unit.resolved}
									/>
								{/if}
							</div>
						{:else if unit.kind === "codeExecution"}
							<div data-exclude-from-copy>
								<CodeExecutionCard
									conversationId={convId}
									request={unit.request}
									resolved={unit.resolved}
								/>
								{#if unit.nested?.length}
									<NestedToolCalls calls={unit.nested} loading={isLast && loading} />
								{/if}
							</div>
						{:else if unit.kind === "plan"}
							<div data-exclude-from-copy>
								<PlanCard update={unit.update} />
							</div>
						{:else if unit.kind === "delegate"}
							<div data-exclude-from-copy>
								{#if unit.update.type === MessageUpdateType.Browse}
									<BrowseCard
										update={unit.update}
										tool={unit.updates}
										loading={isLast && loading}
									/>
								{:else}
									<SubAgentCard
										update={unit.update}
										tool={unit.updates}
										loading={isLast && loading}
									/>
								{/if}
							</div>
						{:else if unit.kind === "memory"}
							<div data-exclude-from-copy>
								<MemoryCard update={unit.update} />
							</div>
						{:else if unit.kind === "backgroundTask"}
							<div data-exclude-from-copy>
								<BackgroundTaskCard update={unit.update} />
							</div>
						{:else if unit.kind === "agentSession"}
							<div data-exclude-from-copy>
								<AgentSessionCard update={unit.update} />
							</div>
						{:else if unit.kind === "files"}
							<div data-exclude-from-copy>
								<ProducedFilesCard conversationId={convId} files={unit.files} />
							</div>
						{:else if unit.kind === "presented"}
							<div data-exclude-from-copy>
								{#if presentedCard}
									{@render presentedCard(unit.presented)}
								{:else}
									<ToolUpdate tool={unit.updates} loading={false} />
								{/if}
							</div>
						{:else if unit.kind === "subagent"}
							<div data-exclude-from-copy>
								{#if subagentCard}
									{@render subagentCard(unit.anchor)}
								{:else}
									<!-- Defensive fallback, same as the flat branch's. -->
									<ToolUpdate tool={unit.updates} loading={false} />
								{/if}
							</div>
						{:else if unit.kind === "group"}
							<div data-exclude-from-copy class="not-last:mb-1 has-[+.prose]:mb-2! [.prose+&]:mt-3">
								{#if unit.blocks.length > 1}
									<!-- Collapse the whole run into a single summary -->
									<ToolCallsSummary blocks={unit.blocks} toolCount={unit.toolCount} />
								{:else}
									<!-- A lone process block stays standalone -->
									{@const only = unit.blocks[0]}
									{#if only.type === "think"}
										<OpenReasoningResults
											content={only.content}
											loading={false}
											bind:open={thinkingOpen[blocks.indexOf(only)]}
										/>
									{:else}
										<ToolUpdate tool={only.updates} loading={false} />
									{/if}
								{/if}
							</div>
						{/if}
					{/each}
					<!-- Nested path (answer started): the ridge trails the last block while the turn runs,
					     unless an empty text unit already draws it or a block shows progress. -->
					{#if isLast && loading && blocks.length > 0 && !waitingOnUser && !trailingBlockShowsProgress && !(renderUnits.at(-1)?.kind === "text" && (renderUnits.at(-1) as { content: string }).content.length === 0)}
						<MessageAvatar
							animating
							classNames="loading mt-1 inline-block h-3 md:h-4 w-auto select-none"
						/>
					{/if}
				{/if}
				{#if isLast && loading}
					<SilenceNotice
						signature={`${message.content?.length ?? 0}:${message.updates?.length ?? 0}:${toolDraft?.bytes ?? 0}`}
						active={isLast && loading}
						bind:quiet={silent}
					/>
				{/if}
				{#if toolDraft && !silent}
					<!-- A call whose arguments are still streaming in: a long write never looks hung. -->
					<p class="mt-1 text-xs text-ink-faint" role="status" aria-live="off">
						{m["chat.tool_writing"]({
							name: toolDraft.name,
							kb: (toolDraft.bytes / 1024).toFixed(1),
						})}
					</p>
				{/if}
			</div>

			{#if waitingState}
				<TurnWaitBanner
					until={waitingState.until ?? 0}
					reason={waitingState.reason}
					conversationId={convId}
					messageId={message.id}
					canWake={!readOnly}
				/>
			{:else if providerRefusal && providerRecovery && isLast && !loading}
				<ProviderRefusedCard
					refusal={providerRefusal}
					recovery={providerRecovery}
					onretry={onretry ? () => onretry?.({ id: message.id }) : undefined}
				/>
			{:else if failedReason}
				<TurnFailedBanner reason={failedReason} isLatest={isLatestFailedTurn} />
			{:else if streamError}
				{#if effortRefusal && onchangeeffort && isLast && !loading}
					<EffortRefusedCard
						refusal={effortRefusal}
						onchange={(level) =>
							onchangeeffort?.({ id: message.id, level, expected: effortRefusal.expected })}
					/>
				{:else}
					<TurnFailedBanner reason={streamError} isLatest />
				{/if}
				{#if onretry && isLast && !loading}
					<TurnFailedActions
						onretry={() => onretry?.({ id: message.id })}
						oncontinue={blocks.length > 0 || message.content
							? () => onretry?.({ id: message.id, continueFromPartial: true })
							: undefined}
					/>
				{/if}
			{:else if loopStopped}
				<TurnStoppedNote />
			{/if}
		</div>

		{#if message.routerMetadata || message.content}
			<div
				class="absolute -bottom-3.5 {message.routerMetadata && messageInfoWidth > messageWidth
					? 'left-1 pl-1 @2xl:pl-7'
					: 'left-0'} flex max-w-[100cqw] items-center gap-0.5 transition-opacity md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100"
				bind:offsetWidth={messageInfoWidth}
			>
				{#if message.routerMetadata && (message.routerMetadata.route || message.routerMetadata.model || message.routerMetadata.provider) && (!isLast || !loading)}
					<div
						class="mr-2 flex items-center gap-1.5 truncate text-xs whitespace-nowrap text-ink-faint @xl:text-xs"
					>
						{#if message.routerMetadata.route && message.routerMetadata.model}
							<span class="truncate rounded-sm bg-sunken px-1 font-mono @xl:py-px">
								{message.routerMetadata.route}
							</span>
							<span class="text-ink-faint">{m["chat.message.with"]()}</span>
							<span class="truncate rounded-sm bg-sunken px-1.5 font-mono @xl:py-px">
								{message.routerMetadata.model.split("/").pop()}
							</span>
						{/if}
						{#if message.routerMetadata.provider}
							<span class="text-ink-faint @max-xl:hidden">{m["chat.message.via"]()}</span>
							<span class="truncate rounded-sm bg-sunken px-1 font-mono @max-xl:hidden @xl:py-px">
								{message.routerMetadata.provider}
							</span>
						{/if}
					</div>
				{/if}
				{#if !(isLast && loading)}
					<CopyToClipBoardBtn
						onClick={() => {
							isCopied = true;
						}}
						classNames="btn inline-flex size-6 items-center justify-center rounded-xs p-1 text-ink-faint hover:text-ink-muted focus:ring-0"
						value={contentWithoutThink}
						iconClassNames="size-3.5"
					/>
					{#if onretry && !loading}
						<button
							class="btn inline-flex size-6 items-center justify-center rounded-xs p-1 text-ink-faint hover:text-ink-muted focus:ring-0"
							data-testid="msg-action-retry"
							title={m["chat.message.retry"]()}
							type="button"
							onclick={() => {
								onretry?.({ id: message.id });
							}}
						>
							<LucideRotateCw class="size-3.5" />
						</button>
					{/if}
					<!-- Not on the coding-agent panel's replay (it passes `messageActions`):
					     agent requests show in the gateway log, not here. -->
					{#if !messageActions}
						<TurnInfo {message} />
					{/if}
					{#if messageActions && (messageActionsWhen ? messageActionsWhen(message) : turnStateOf(message)?.state === "done")}
						{@render messageActions(message)}
					{/if}
					{#if alternatives.length > 1 && editMsdgId === null}
						<Alternatives
							{message}
							{alternatives}
							{loading}
							onshowAlternateMsg={(payload) => onshowAlternateMsg?.(payload)}
						/>
					{/if}
				{/if}
			</div>
		{/if}
	</div>
	{#if lightboxSrc}
		<ImageLightbox src={lightboxSrc} onclose={() => (lightboxSrc = null)} />
	{/if}
{/if}
{#if message.from === "user"}
	<div
		class="group relative {alternatives.length > 1 && editMsdgId === null
			? 'mb-7'
			: ''} w-full items-start justify-start gap-4"
		data-message-id={message.id}
		data-message-type="user"
		role="presentation"
		onclick={() => (isTapped = !isTapped)}
		onkeydown={() => (isTapped = !isTapped)}
	>
		<div class="flex w-full flex-col gap-2">
			{#if message.files?.length}
				<ImageGroup class="flex w-full flex-wrap justify-end gap-4">
					{#each message.files as file}
						<UploadedFile {file} canClose={false} {fileBaseUrl} canDownloadWithheld={!readOnly} />
					{/each}
				</ImageGroup>
			{/if}

			<div class="flex w-full flex-row flex-nowrap">
				{#if !editMode}
					{#if message.sentBy}
						<!-- Another session wrote this with `session_send`: not the
						     person's words, so it is drawn as a different voice — a
						     tinted card, headed by who it is from and a link to them. -->
						<div class="w-full px-5 py-3.5" data-testid="sent-by-agent">
							<div class="w-fit max-w-full rounded-xl border border-line bg-sunken px-3 py-2">
								<p class="mb-1 flex min-w-0 items-center gap-1 text-xs font-medium text-ink-muted">
									<LucideBot class="size-3.5 shrink-0" />
									{#if message.sentBy.computerId}
										<span class="shrink-0" data-testid="sent-by-computer"
											>{m["chat.message.from_your_agent"]({
												computer: message.sentBy.computer ?? "",
											})}</span
										>
									{:else}
										<span class="shrink-0">{m["chat.message.from_agent"]()}</span>
									{/if}
									{#if message.sentBy.computerId}
										<span class="shrink-0" aria-hidden="true">·</span>
										<!-- A session of another of the user's computers (ADR 0121): the link
										     opens it on that computer, and the label names the computer from
										     Cerea's own record carried in `sentBy`, never from the text. -->
										<a
											href="{base}/code?device={encodeURIComponent(
												message.sentBy.computerId
											)}&agent={encodeURIComponent(message.sentBy.sessionId)}"
											class="min-w-0 truncate underline-offset-2 hover:underline"
											data-testid="sent-by-link">{message.sentBy.title}</a
										>
									{:else if sessionLinks}
										<a
											href={sessionLinks.href(message.sentBy.sessionId)}
											class="min-w-0 truncate underline-offset-2 hover:underline"
											data-testid="sent-by-link">{message.sentBy.title}</a
										>
									{:else}
										<span class="min-w-0 truncate">{message.sentBy.title}</span>
									{/if}
								</p>
								<p class="text-wrap wrap-break-word whitespace-break-spaces text-ink-muted">
									{(message.sentBy.computerId ? peerTextOf(message.content) : null) ??
										message.content.trim()}
								</p>
								{#if message.sentBy.computerId}
									<p class="mt-1 text-xs text-ink-muted" data-testid="sent-by-approved">
										{m["chat.message.you_approved"]()}
									</p>
								{/if}
							</div>
						</div>
					{:else if message.command}
						<!-- A slash command run (PROTOCOL.md §7): the bubble is the
						     invocation; the expanded template — which opencode ran
						     on this machine as the prompt — folds into a collapsed
						     disclosure beneath it, so the transcript reads the
						     command while keeping every word it produced. -->
						<div class="w-full px-5 py-3.5">
							<div class="flex max-w-full flex-wrap items-baseline gap-x-2 gap-y-1">
								<code
									class="w-fit rounded-md bg-sunken px-1.5 py-0.5 font-mono text-sm text-ink-muted"
								>
									/{message.command.name}
								</code>
								{#if message.command.arguments}
									<span
										class="min-w-0 text-sm text-wrap wrap-break-word whitespace-break-spaces text-ink"
									>
										{message.command.arguments}
									</span>
								{/if}
							</div>
							<details class="mt-1">
								<summary class="cursor-pointer text-xs text-ink-faint select-none">
									{m["chat.message.expanded_command"]()}
								</summary>
								<p
									class="mt-1 text-sm text-wrap wrap-break-word whitespace-break-spaces text-ink-faint"
								>
									{message.content.trim()}
								</p>
							</details>
						</div>
					{:else}
						<CollapsibleUserText
							text={message.content.trim()}
							class="disabled appearance-none px-5 py-3 text-wrap wrap-break-word whitespace-break-spaces text-ink"
						/>
					{/if}
				{:else}
					<form
						class="mt-3 flex w-full flex-col"
						bind:this={editFormEl}
						onsubmit={(e) => {
							e.preventDefault();
							onretry?.({ content: editContentEl?.value, id: message.id });
							editMsdgId = null;
						}}
					>
						<textarea
							class="w-full rounded-xl bg-sunken px-5 py-3.5 wrap-break-word whitespace-break-spaces text-ink-muted *:h-max focus:outline-hidden"
							rows="5"
							bind:this={editContentEl}
							value={message.content.trim()}
							onkeydown={handleKeyDown}
							required
						></textarea>
						<div class="flex w-full flex-row flex-nowrap items-center justify-center gap-2 pt-2">
							<button
								type="submit"
								class="btn rounded-lg px-3 py-1.5 text-sm
                                {loading
									? 'bg-sunken text-ink-faint'
									: 'bg-sunken text-ink-muted hover:bg-hover hover:text-ink focus:ring-0'}
								"
								disabled={loading}
							>
								{m["chat.message.send"]()}
							</button>
							<button
								type="button"
								class="btn rounded-xs p-2 text-sm text-ink-faint hover:text-ink-muted focus:ring-0"
								onclick={() => {
									editMsdgId = null;
								}}
							>
								{m["app.cancel"]()}
							</button>
						</div>
					</form>
				{/if}
			</div>
			<!-- Right-aligned under the bubble, which sits right. -->
			<div class="absolute right-0 -bottom-4 mr-3.5 flex w-full items-center justify-end gap-1.5">
				{#if alternatives.length > 1 && editMsdgId === null}
					<Alternatives
						{message}
						{alternatives}
						{loading}
						onshowAlternateMsg={(payload) => onshowAlternateMsg?.(payload)}
					/>
				{/if}
				{#if message.dictated && !editMode}
					<!-- Some of this message was spoken; the model was told. -->
					<span
						class="flex h-5 items-center px-1 text-ink-faint"
						role="img"
						data-testid="dictated-mark"
						title={m["chat.message.dictated"]()}
						aria-label={m["chat.message.dictated"]()}
					>
						<LucideMic class="size-3.5" />
					</span>
				{/if}
				{#if (alternatives.length > 1 && editMsdgId === null) || !editMode}
					{#if onretry && !loading}
						<button
							class="hidden h-5 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-ink-faint group-hover:flex hover:flex hover:bg-hover hover:text-ink lg:-right-2 {isTapped
								? '[@media(hover:none)]:flex'
								: ''}"
							title={m["chat.message.edit"]()}
							type="button"
							onclick={() => {
								if (requireAuthUser()) return;
								editMsdgId = message.id;
							}}
						>
							<LucidePen />
							{m["chat.message.edit"]()}
						</button>
					{/if}
					<button
						class="hidden h-5 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs group-hover:flex hover:flex hover:bg-hover lg:-right-2 {isTapped
							? '[@media(hover:none)]:flex'
							: ''} {isUserMsgCopied ? 'text-ok' : 'text-ink-faint hover:text-ink-muted'}"
						title={m["app.copy.title"]()}
						type="button"
						onclick={async () => {
							try {
								if (window.isSecureContext && navigator.clipboard) {
									await navigator.clipboard.writeText(message.content);
								} else {
									const textArea = document.createElement("textarea");
									textArea.value = message.content;
									// Off-screen + preventScroll so the legacy copy path
									// (insecure contexts) can't scroll-jump or shift layout.
									textArea.style.cssText = "position: fixed; opacity: 0;";
									document.body.appendChild(textArea);
									textArea.focus({ preventScroll: true });
									textArea.select();
									document.execCommand("copy");
									document.body.removeChild(textArea);
								}
								isUserMsgCopied = true;
								clearTimeout(userCopyTimeout);
								userCopyTimeout = setTimeout(() => {
									isUserMsgCopied = false;
								}, 1000);
							} catch (err) {
								console.error("Could not copy:", err);
							}
						}}
					>
						{#if isUserMsgCopied}
							<LucideCheck class="scale-[0.85]" />
							{m["chat.message.copied"]()}
						{:else}
							<LucideCopy class="scale-[0.85]" />
							{m["chat.message.copy"]()}
						{/if}
					</button>
				{/if}
			</div>
		</div>
	</div>
{/if}

<style>
	@keyframes loading {
		to {
			stroke-dashoffset: 122.9;
		}
	}
</style>
