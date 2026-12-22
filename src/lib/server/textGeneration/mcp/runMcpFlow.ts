import { endOnUserTurn } from "#lib/server/textGeneration/utils/endOnUserTurn.ts";
import { gatewayFetch } from "#lib/server/gatewayFetch.ts";
import {
	THINK_CLOSE,
	THINK_OPEN,
	thinkBlockCapturePattern,
	thinkBlockPattern,
} from "#lib/utils/thinkTags.ts";
import { collections } from "#lib/server/database.ts";
import { m } from "#lib/paraglide/messages.js";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";
import type { McpServerConfig } from "#lib/server/mcp/httpClient.ts";
import { mcpLocalsFor, type ResolvedServer } from "#lib/server/mcp/selection.ts";
import { createConnectorRuntime, type TurnConnectorRuntime } from "./connectorRuntime";
import { connectorCatalogNotice, createLoadToolsBuiltin } from "../builtinTools/loadToolsTool";
import { callableServers } from "#lib/server/mcp/serverOverlays.ts";
import { getOpenAiToolsForMcp } from "#lib/server/mcp/tools.ts";
import type {
	ChatCompletionChunk,
	ChatCompletionCreateParamsStreaming,
	ChatCompletionMessageFunctionToolCall,
	ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type { Stream } from "openai/streaming";
import { isPlaywrightConfig } from "#lib/server/browser/playwrightHints.ts";
import { buildToolPreprompt, unavailableConnectorsNotice } from "../utils/toolPrompt";
import type { EndpointMessage } from "../../endpoints/endpoints";
import { executeToolCalls, type NormalizedToolCall } from "./toolInvocation";
import {
	createBrowserLeaseScope,
	type BrowserLeaseScope,
} from "#lib/server/browser/playwrightLease.ts";
import {
	hasPictureMessage,
	isPictureMessage,
	isRejectedRequest,
	withoutOlderPictures,
	withoutPictures,
	type PictureState,
} from "./pictureMessages";
import {
	functionToolCalls,
	hasTruncatedToolCall,
	parseToolArguments,
	withParseableArguments,
} from "./toolArgs";
import { createToolBlocker } from "./toolBlocker";
import type { TextGenerationContext } from "../types";
import { buildImageRefResolver } from "./fileRefs";
import { playwrightToolOf, trimPlaywrightPageText } from "#lib/server/browser/playwrightTrim.ts";
import { prepareMessagesWithFiles } from "#lib/server/textGeneration/utils/prepareFiles.ts";
import {
	historyImageOptions,
	imageProcessorOptionsFor,
	makeImageProcessor,
	remainingImageBudget,
} from "#lib/server/endpoints/images.ts";
import { logger } from "#lib/server/logger.ts";
import { AbortedGenerations } from "#lib/server/abortedGenerations.ts";
import { withoutContentLength } from "#lib/server/undiciCompat.ts";
import { guardReasoningEffort, type SdkEffort } from "#lib/server/reasoningEffort.ts";
import { createRepeatedCallGuard } from "./repeatedCallGuard";
import { withRepairedToolSchemas } from "#lib/server/mcp/schemaRepair.ts";
import { createSchemaPreflightGuard } from "#lib/server/mcp/preflightGuard.ts";
import { composeGuards } from "./toolGuard";
import { withUpstreamRetry } from "../utils/upstreamRetry";
import {
	linkedRequestSignal,
	StreamIdleError,
	streamIdleTimeoutMs,
	streamToolCallIdleTimeoutMs,
	withIdleTimeout,
} from "../utils/idleTimeout";
import { stripThink } from "#lib/utils/stripThink.ts";
import { getEnabledBuiltinTools, isNestedAgentTool, shouldSkipMcpFlow } from "../builtinTools";
import { ARTIFACT_TOOL_NAME } from "../builtinTools/artifactTool";
import { artifactsEnabledForTurn, artifactsModeForTurn, type ArtifactsMode } from "../artifacts";
import { extractArtifactDraft } from "./artifactDraft";
import { EXECUTE_CODE_TOOL_NAME } from "../builtinTools/executeCodeTool";
import { DELEGATE_TOOL_NAME } from "../builtinTools/delegateTool";
import { backgroundTasksEnabled } from "#lib/server/backgroundTasks/limits.ts";
import { VIEW_IMAGE_TOOL_NAME } from "../builtinTools/viewImageTool";
import { DOC_OUTLINE_TOOL_NAME } from "../builtinTools/documentTools";
import { DOC_EXTRACT_TOOL_NAME } from "../builtinTools/docExtractTool";
import { DOC_READ_TOOL_NAME, LOOK_DOC_TOOL_NAME } from "../builtinTools/toolNames";
import { resolveWebSearchFor } from "#lib/server/webSearch/config.ts";
import {
	MAX_RECOVERED_EXECUTE_CODE_CALLS,
	recoverLeakedExecuteCodeCall,
} from "./leakedExecuteCode";
import { UNTRUSTED_SYSTEM_LINE } from "../untrusted";
import { urlsInUserText } from "../builtinTools/webFetchTool";
import { injectPlanState, PLAN_TOOL_NAME } from "../builtinTools/planTool";
import { billToHeader } from "#lib/server/billTo.ts";
import { turnTagHeader } from "#lib/server/turnCost.ts";
import {
	TurnStatsCollector,
	type CallReport,
	redactionFromError,
	redactionRequestHeaders,
} from "#lib/server/turnStats.ts";
import { rendererConfigured } from "#lib/server/fetching/index.ts";
import { getCapabilities as getDocumentCapabilities } from "#lib/server/documents/client.ts";
import { approvalStateFor, resolveToolApprovalPolicy } from "../toolApprovalPolicy";
import type { ToolReviewer } from "#lib/types/ChatToolReview.ts";
import { chatToolReviewer, gateFor, getChatToolAutoConfig } from "#lib/server/review/chatTools.ts";
import type { ModelPromptInput, PriorCall } from "#lib/server/review/context.ts";
import type { Message } from "#lib/types/Message.ts";
import { recordRound, userMessagesOf, withRunContext } from "#lib/server/review/runHistory.ts";
import { codeModeAvailable } from "#lib/server/codeExecution/codeMode.ts";
import { resumeAnsweredSubAgents } from "../builtinTools/subAgentApprovals";
import { schedulesEnabled } from "#lib/server/schedules/limits.ts";
import { toPrimitive } from "./toolParams";
import { agentSessionsOffer, AGENT_SESSION_TOOL_NAMES } from "../builtinTools/agentSessionTools";
import { notOfferedNotes } from "../builtinTools/notOffered";
import { appConfig } from "#lib/server/appConfig.ts";
import { findSettings } from "#lib/server/settingsStore.ts";

export type RunMcpFlowContext = Pick<
	TextGenerationContext,
	| "model"
	| "conv"
	| "forceMultimodal"
	| "forceTools"
	| "reasoningEffort"
	| "reasoningOverride"
	| "artifactsOverride"
	| "locals"
	| "generationId"
	| "messageId"
> & { messages: EndpointMessage[] };

// Only "not_applicable" means MCP never ran and the caller should generate normally.
// Every other result has already emitted its own final answer.
export type McpFlowResult =
	| "completed"
	| "not_applicable"
	| "aborted"
	| "exhausted"
	/** A 2026-era prompt is open; the run ends here and resumes when it is answered. */
	| "awaiting_input";

// Rounds with parallel tool calls are cheap, and a long tool phase that is
// getting somewhere should not be cut short; when the budget does run out the
// turn still answers — the no-tools call after the loop asks for the answer
// itself instead of leaving the person with the last round's preamble.
//
// A turn stops at whichever of three limits comes first: the round ceiling, a
// wall-clock budget for the whole turn, or a token budget (input plus output
// over the main model's rounds; each round re-sends the context, so this is
// what the turn costs). Constants, not settings.
export const MAX_TOOL_ROUNDS = 80;
/** The tool phase of one turn, from its start; matches the 20-minute per-round idle limit. */
export const MAX_TURN_MS = 20 * 60 * 1000;
export const MAX_TURN_TOKENS = 2_500_000;

/** Which limit ended a tool phase. */
export type TurnLimit = "rounds" | "time" | "tokens";

/**
 * What the model is told when the turn hit its limit. It goes to the model, not
 * the UI. It must never promise to continue: nothing runs after this answer
 * until the person sends another message.
 */
export function turnLimitInstruction(limit: TurnLimit): string {
	const what =
		limit === "rounds"
			? "its limit on tool rounds"
			: limit === "time"
				? "its time limit"
				: "its limit on work";
	return `[SYSTEM: This turn has reached ${what}, so no more tools can be used in it, and nothing will run after this reply until the person writes again. Answer the person now. Say that you stopped at the turn's limit, say exactly how far you got and what is still left to do, and tell them they can write "continue" to carry on from there. Do not say you will carry on or keep working on it in this reply; you will not.]`;
}

/**
 * What the model is told when a tool call was cut off by the output limit. The cause is nearly
 * always an argument that is too large for one reply (file content pasted inline), so the way out
 * is named: a `{"$file": ...}` reference, a split, or asking the person. Exported for the test.
 */
export function truncatedToolCallNudge(fileRefs: boolean): string {
	const way = fileRefs
		? 'If the content is a file (an attachment, or one you saved in the sandbox), pass it by reference instead: use {"$file": "<name>"} for text, or {"$file": "<name>", "encoding": "base64"} for binary, where the argument expects the content, and the server fills it in. Otherwise split the work across several smaller calls, or tell the user it is too large to send.'
		: "Split the work across several smaller calls, or tell the user it is too large to send.";
	return `[SYSTEM: Your previous response hit the output limit before the tool call was complete, so the call was discarded and nothing was sent. The arguments were too large for one reply. Do not inline large or binary content again. ${way}]`;
}

// Each retry costs a tool round, so give up quickly and answer without the tool.
const MAX_TRUNCATED_TOOL_CALL_RETRIES = 2;

// One more attempt after a final answer ends before any visible content —
// cut by the output limit, or a stream that died mid-think-block with no "length"
// signal. If the nudged retry is cut too, the budget is simply too small for
// this answer and retrying again just burns rounds — finalize what exists,
// marked interrupted.
const MAX_CUT_ANSWER_RETRIES = 1;

// One more attempt after a final answer that writes a tool call as text markup
// (<tool_name> tags) instead of making it: nothing ran, the user would see
// broken markup in place of a working control, and the turn usually hinges on
// the call actually happening. Observed with GLM-class models whose provider
// template leaks their native tool syntax into content. A second leak
// finalizes as-is rather than looping on a model that cannot comply.
const MAX_LEAKED_TOOL_CALL_RETRIES = 1;
/**
 * The `<tool_call>name<arg_key>k</arg_key><arg_value>v</arg_value>` dialect, for
 * a leak that carries no advertised tool name to match on.
 *
 * Two adjacent tags, never one: a single `</function>` or `</tool_call>` appears
 * in an answer that documents this syntax or quotes sample XML, and treating
 * that as a leak would throw the answer away and tell the model to make a call
 * it was never asked for. The pairs below are the structure a half-parsed call
 * leaves behind and are not something prose produces.
 */
const LEAKED_CALL_MARKUP =
	/<\/arg_key>\s*<arg_value>|<\/arg_value>\s*(?:<arg_key>|<\/(?:tool_call|function)>)|<\/function>\s*<\/tool_call>/;

// When a turn would otherwise end without an answer — the tool-round budget
// ran out, or the model put its answer only in its reasoning after tools ran
// — one last call goes out with the tools taken away, asking for the answer
// itself. Every tool result already produced stays in the conversation.
const ANSWER_NOW_INSTRUCTION =
	"[SYSTEM: The tool phase of this turn is over. Answer the person now with what you have; say plainly what you couldn't find or do.]";

/** The part of a completion's reply a person reads, with reasoning blocks removed. */
const visibleOf = (text: string) => text.replace(thinkBlockPattern("g"), "").trim();

/** The text deltas of one streaming chunk, however the provider shapes them. */
function deltaText(delta: { content?: string | Array<{ text?: string }> | null }): string {
	if (typeof delta.content === "string") return delta.content;
	const maybeParts = delta.content as unknown;
	if (Array.isArray(maybeParts)) {
		return maybeParts
			.map((part) =>
				typeof part === "object" &&
				part !== null &&
				"text" in part &&
				typeof (part as Record<string, unknown>).text === "string"
					? String((part as Record<string, unknown>).text)
					: ""
			)
			.join("");
	}
	return "";
}

/** The reasoning deltas of one streaming chunk, under any provider's field name. */
function deltaReasoning(delta: object): string {
	// Not in the OpenAI delta type; each field is set by some gateway or other.
	const fields = delta as {
		reasoning?: unknown;
		reasoning_content?: unknown;
		reasoning_text?: unknown;
	};
	for (const value of [fields.reasoning, fields.reasoning_content, fields.reasoning_text]) {
		if (typeof value === "string") return value;
	}
	return "";
}

/**
 * Folds one stream's provider reasoning deltas and content deltas into the
 * single token stream the client reads, reasoning wrapped in the think tag.
 * A blank reasoning delta cannot open a block on its own, but is not thrown
 * away either: whitespace-only deltas are held until a non-blank one opens the
 * block, so the persisted trace stays byte-exact. Once a block is open every
 * reasoning delta counts, blank or not, and the first content delta closes it.
 */
function createReasoningMerger() {
	let open = false;
	let pendingWhitespace = "";
	return {
		/** Whether the stream is inside a reasoning block right now. */
		get open() {
			return open;
		},
		/** The tokens one chunk's deltas add to the stream ("" when it adds none). */
		push(content: string, reasoning: string): string {
			let combined = "";
			if (reasoning.length > 0) {
				if (open) {
					combined += reasoning;
				} else if (reasoning.trim().length > 0) {
					combined += THINK_OPEN + pendingWhitespace + reasoning;
					pendingWhitespace = "";
					open = true;
				} else {
					pendingWhitespace += reasoning;
				}
			}
			if (content.length > 0) {
				if (open) {
					combined += THINK_CLOSE + content;
					open = false;
				} else {
					combined += content;
				}
			}
			return combined;
		},
		/** The closing tag when a block is still open (and the block is then closed), else "". */
		close(): string {
			if (!open) return "";
			open = false;
			return THINK_CLOSE;
		},
	};
}

/** Whether a chunk holds anything of what the gateway reports besides text. */
function carriesReport(chunk: unknown): boolean {
	const c = chunk as { usage?: unknown; pystino_redaction?: unknown; pystino_cost?: unknown };
	return Boolean(c.usage || c.pystino_redaction || c.pystino_cost);
}

/**
 * One turn of the tool loop. The turn holds the lease on the computers whose Playwright browser it
 * drives (ADR 0144) from its first call to that browser until this generator ends, however it ends.
 */
export async function* runMcpFlow(
	args: Omit<RunMcpFlowInnerArgs, "browserLeases">
): AsyncGenerator<MessageUpdate, McpFlowResult, undefined> {
	const browserLeases = createBrowserLeaseScope();
	try {
		return yield* runMcpFlowInner({ ...args, browserLeases });
	} finally {
		await browserLeases.releaseAll();
	}
}

type RunMcpFlowInnerArgs = RunMcpFlowContext & {
	preprompt?: string;
	/** What was retrieved for this turn's question: sent on the latest user message, not in the system prompt. */
	turnContext?: string;
	/** The line about PDFs the user edited, given the tool of this turn that reads them (ADR 0168). */
	pdfEditsNote?: (readWith: string | null) => Promise<string | null>;
	/** The administrator's block, already at the start of `preprompt`: moved to the very front here. */
	adminInstructions?: string;
	abortSignal?: AbortSignal;
	abortController?: AbortController;
	promptedAt?: Date;
	browserLeases: BrowserLeaseScope;
	/** Only carry on the helpers that paused on an approval (ADR 0147), then end: no model round. */
	resumeSubAgentsOnly?: boolean;
	/**
	 * The branch's messages as stored, before `preprocessMessages` (which puts clipboard pastes ahead
	 * of the typed text). The reviewer's view of what the user wrote is built from these (ADR 0156).
	 */
	reviewMessages?: ReadonlyArray<Pick<Message, "from" | "content" | "origin" | "createdAt">>;
};

async function* runMcpFlowInner({
	browserLeases,
	model,
	conv,
	messages,
	forceMultimodal,
	forceTools,
	reasoningEffort,
	reasoningOverride,
	artifactsOverride,
	locals,
	generationId,
	messageId,
	preprompt,
	turnContext: givenTurnContext,
	pdfEditsNote,
	adminInstructions,
	abortSignal,
	abortController,
	resumeSubAgentsOnly,
	promptedAt,
	reviewMessages,
}: RunMcpFlowInnerArgs): AsyncGenerator<MessageUpdate, McpFlowResult, undefined> {
	// Helper to check if generation should be aborted via DB polling
	// Also triggers the abort controller to cancel active streams/requests
	const checkAborted = (): boolean => {
		if (abortSignal?.aborted) return true;
		const abortTime = AbortedGenerations.getInstance().getAbortTime(conv._id.toString());
		if (abortTime && promptedAt && abortTime > promptedAt) {
			// Trigger the abort controller to cancel active streams
			if (abortController && !abortController.signal.aborted) {
				abortController.abort();
			}
			return true;
		}
		return false;
	};
	// The gateway's search tool is metered to the person asking, so it needs
	// their token and their own search-tier grants; both are read here, where
	// the turn's identity is already in hand, and the tool withholds itself
	// when either is missing. The user-side switch is their web-search
	// setting. The settings doc is keyed the way the
	// settings API keys it: by user when signed in, by session otherwise.
	const turnToken = locals?.token;
	const identityUser = locals?.user;
	const identitySession = locals?.sessionId;
	const serverSettings = identityUser
		? await findSettings({ userId: identityUser._id })
		: identitySession
			? await findSettings({ sessionId: identitySession })
			: null;
	// Only user-authored URLs start trusted. The search builtin adds its own
	// returned URLs to this set, so an assistant cannot manufacture a fetch
	// target by writing a URL into its text response.
	const allowedFetchUrls = new Set(
		messages
			.filter((message) => message.from === "user")
			.flatMap((message) => urlsInUserText(message.content))
	);
	// Web search has no per-chat switch: the user's opt-out
	// (`Settings.webSearchEnabled === false`) wins, then a project that turns
	// it off, otherwise it is on (see `resolveWebSearchEnabled`).
	let projectWebSearchDefault: boolean | undefined;
	try {
		if (conv.projectId) {
			const project = await collections.projects.findOne({ _id: conv.projectId });
			if (typeof project?.defaultWebSearch === "boolean") {
				projectWebSearchDefault = project.defaultWebSearch;
			}
		}
	} catch {
		// A project that cannot be read contributes no default; the turn still runs.
	}
	const { resolveWebSearchEnabled } = await import("#lib/server/webSearchDefaults.ts");
	// Chat override, then the user's setting, then `manual` (ADR 0075) — the
	// same defaults-vs-state split `webSearch` already uses. Resolved once so
	// the builtin's gate and the MCP pre-call checkpoint below agree.
	// A scheduled run has nobody to approve anything: whatever the user's policy or earlier grants
	// say, every tool that needs approval is refused (the web_fetch URL gate stays as it is).
	const { policy: toolApprovalPolicy, approvedTools } = approvalStateFor({
		scheduledRun: locals?.scheduledRun,
		policy: resolveToolApprovalPolicy(conv, serverSettings),
		approvedTools: conv.approvedTools ?? [],
	});
	// The chat's second option is Allow or Auto, as the administrator chose (ADR 0147). Under Auto the
	// gate is `manual` with a reviewer in front of each card, so a call the reviewer is not sure of
	// still reaches the person, and an unattended run is refused it. A deployment set to Auto
	// without a usable reviewer gives the person cards (Ask), never Allow. The builtins keep reading
	// `toolApprovalPolicy` (their own checks run after the gate cleared a call).
	let gatePolicy: "always-allow" | "manual" = toolApprovalPolicy;
	const reviewUserMessages = userMessagesOf(reviewMessages ?? messages);
	// A schedule's prompt that the assistant or an agent wrote is not the user's words: it goes to the
	// reviewer's part 2, labelled with its writer (ADR 0156).
	const promptWriter = locals?.scheduledRun?.promptWriter;
	const reviewModelPrompts: ModelPromptInput[] = [];
	if (promptWriter) {
		const turnPrompt = userMessagesOf(reviewMessages ?? messages).at(-1)?.text ?? "";
		if (turnPrompt.trim()) {
			reviewModelPrompts.push({
				writer:
					promptWriter === "chat"
						? "the chat assistant (a schedule's prompt)"
						: "a coding agent (a schedule's prompt)",
				text: turnPrompt,
			});
		}
	}
	const reviewRun: { calls: PriorCall[]; explanation: string } = { calls: [], explanation: "" };
	let toolReviewer: ToolReviewer | undefined;
	let autoReview = false;
	if (toolApprovalPolicy === "always-allow" && locals?.user) {
		const autoConfig = await getChatToolAutoConfig();
		const gate = gateFor(toolApprovalPolicy, autoConfig);
		gatePolicy = gate.gatePolicy;
		autoReview = gate.autoReview;
		if (gate.useReviewer) {
			// The reviewer reads the user's own words and what this run did so far (ADR 0156), from
			// the branch and the rounds already finished; `reviewRun` is filled as the loop goes.
			toolReviewer = withRunContext(
				chatToolReviewer({
					userId: locals.user._id,
					conversationId: conv._id.toString(),
					conversationTitle: conv.title ?? "",
					turnToken: locals.token,
					config: autoConfig,
				}),
				() => ({
					userMessages: reviewUserMessages,
					...(reviewModelPrompts.length ? { modelPrompts: reviewModelPrompts } : {}),
					priorCalls: reviewRun.calls,
					...(reviewRun.explanation ? { agentExplanation: reviewRun.explanation } : {}),
				})
			);
		}
	}
	// Resolved here, not inside getEnabledBuiltinTools: an async network probe
	// has no business in that otherwise-synchronous decision function, the
	// same reason searchModelIds is resolved by this caller too. Only probed
	// when a renderer is configured — a probe against a deployment with none
	// would just be a wasted request to nothing.
	let playwrightReachable = false;
	if (rendererConfigured()) {
		const { probePlaywrightHealth } = await import("#lib/server/fetching/playwright.ts");
		playwrightReachable = (await probePlaywrightHealth()).reachable;
	}
	// Both halves of the memory gate, resolved together: the operator's
	// deployment flag and this person's own opt-in, which defaults off. An
	// anonymous turn has no settings document and therefore no memory, which
	// is the right answer anyway — there is nowhere durable to write a fact.
	const { memoryEnabled } = await import("#lib/server/memoryEnabled.ts");
	const memoryAllowed = memoryEnabled() && serverSettings?.memoryEnabled === true;
	// The project pair is offered on the deployment flag and current
	// membership alone, not the personal opt-in: see `projectForMemory`.
	const { projectForMemory } = await import("#lib/server/projects.ts");
	const memoryProject = await projectForMemory(conv.projectId, locals);
	// The project-file tools: a member of the conversation's project, with knowledge on.
	const filesProject = await (
		await import("#lib/server/projects.ts")
	).projectForFiles(conv.projectId, locals);
	// Searching the project's earlier chats (ADR 0139): a member, knowledge on, the switch on.
	const pastChatsProject = await (
		await import("#lib/server/projects.ts")
	).projectForPastChats(conv.projectId, locals);
	// Searching the chat's own knowledge (`search_knowledge`): the stores the automatic retrieval uses.
	const knowledgeScope = await (
		await import("#lib/server/projects.ts")
	).knowledgeScopeFor(conv.projectId, conv.knowledgeBaseIds, locals);
	const pastChatsCaller =
		pastChatsProject || knowledgeScope
			? await (await import("#lib/server/knowledge/service.ts")).callerFrom(locals as App.Locals)
			: undefined;
	// The user's own knowledge bases of this chat (attached, or linked to its project) that the
	// assistant may add files to: only those they own.
	const knowledgeWrite = await (
		await import("#lib/server/knowledge/assistantFiles.ts")
	).knowledgeWriteFor(conv._id, locals);
	const modelSupportsTools = Boolean(model.supportsTools);
	// Canonical blocks this turn's artifact calls already appended, in order.
	// Later rounds validate against earlier rounds' blocks through this, since
	// those blocks are not in the database yet.
	const artifactTurnBlocks: string[] = [];
	// Tool mode needs tools on; the per-model override wins in both directions.
	const artifactToolsEnabled = (forceTools ?? modelSupportsTools) as boolean;
	// Image generation: a model resolved for this person (a catalogue probe with a short
	// deadline, remembered 30s) and the administrator's approval switch. Started here and
	// awaited where the tool list is built, so a cache miss overlaps the rest of the turn's setup.
	const imageGenerationPromise = (async () => {
		if (!(turnToken && artifactToolsEnabled)) return undefined;
		try {
			const { resolveImageModel, imageAskFirst } = await import("#lib/server/imageGeneration.ts");
			const image = await resolveImageModel(turnToken);
			if (!image.model) return undefined;
			return {
				model: image.model,
				askFirst: await imageAskFirst(),
				billHeaders: {
					...billToHeader(locals?.billingOrganization),
					...turnTagHeader(messageId, conv._id),
				},
			};
		} catch (err) {
			logger.warn(
				{ err: String(err) },
				"[images] could not resolve an image model; none this turn"
			);
			return undefined;
		}
	})();
	const artifactsEnabled = artifactsEnabledForTurn({
		artifactsOverride,
		supportsArtifacts: model.supportsArtifacts,
	});
	const artifactsMode: ArtifactsMode = artifactsModeForTurn({
		artifactsOverride,
		supportsArtifacts: model.supportsArtifacts,
		toolsEnabled: artifactToolsEnabled,
		artifactsMode: model.artifactsMode,
	});
	const webSearch = await resolveWebSearchFor(turnToken);
	// Sub-agents: the deployment switch, then the models this person may pick
	// for one. Resolved here, like the search grants, because the second is a
	// network read that has no place in the synchronous builtin list.
	const { delegationEnabled, delegationModelsFor } = await import("#lib/server/delegation.ts");
	const delegation =
		artifactToolsEnabled && delegationEnabled()
			? { models: await delegationModelsFor(locals) }
			: undefined;
	// The document service's capabilities (cached a minute); null when it is
	// not configured or not answering. Resolved here like the probe above.
	const documentCapabilities = await getDocumentCapabilities();
	// `doc_extract` is offered where an upload would have been read: the same question, the same reader.
	const documentExtract = artifactToolsEnabled
		? await (await import("#lib/server/files/extractGate.ts")).docExtractGate(locals, turnToken)
		: undefined;
	// `transcribe` is offered where an audio attachment would have been transcribed: the same model resolution.
	const transcribeGate = artifactToolsEnabled
		? await (await import("#lib/server/files/transcribeGate.ts")).transcribeGate(turnToken)
		: undefined;
	const transcribe = transcribeGate
		? {
				...transcribeGate,
				billHeaders: {
					...billToHeader(locals?.billingOrganization),
					...turnTagHeader(messageId, conv._id),
				},
			}
		: undefined;
	// Set when the endpoint rejects a request carrying look_doc pictures: no more pictures this turn.
	const pictureState: PictureState = { unavailable: false };
	const imageGeneration = await imageGenerationPromise;
	// The chat drives coding-agent sessions (ADR 0106): /code on, the person holds `code_agents`,
	// and a paired machine exists. Resolved here (network-free but two reads), like the memory flags.
	const agentOffer = artifactToolsEnabled ? await agentSessionsOffer(locals) : undefined;
	const agentSessions = agentOffer && "offered" in agentOffer ? agentOffer.offered : undefined;
	const agentToolsWhy = agentOffer && "reason" in agentOffer ? agentOffer.reason : "";
	const builtinTools = getEnabledBuiltinTools({
		conv,
		...(imageGeneration ? { imageGeneration } : {}),
		documentCapabilities,
		...(documentExtract ? { documentExtract } : {}),
		...(transcribe ? { transcribe } : {}),
		// The model sees images (or the user's switch says so) and its pictures-in-tool-turns capability is not off.
		modelSeesImages: Boolean(forceMultimodal ?? model.multimodal) && !model.toolImagesOff,
		pictureState,
		memoryEnabled: memoryAllowed,
		...(memoryProject ? { projectMemoryProjectId: memoryProject._id } : {}),
		...(filesProject ? { projectFilesProject: filesProject } : {}),
		...(knowledgeScope && pastChatsCaller
			? { knowledgeSearch: { scope: knowledgeScope, caller: pastChatsCaller } }
			: {}),
		...(pastChatsProject && pastChatsCaller
			? { pastChats: { project: pastChatsProject, caller: pastChatsCaller } }
			: {}),
		...(knowledgeWrite ? { knowledgeWrite } : {}),
		askUserQuestionEnabled: (
			await import("#lib/server/askUserQuestionEnabled.ts")
		).askUserQuestionEnabled(),
		namespace: locals?.user?.username,
		token: turnToken,
		searchModelIds: webSearch.granted,
		searchBackends: webSearch.backends,
		searchBackend: webSearch.model ?? undefined,
		webSearchEnabled: resolveWebSearchEnabled({
			projectDefault: projectWebSearchDefault,
			settingsEnabled: serverSettings?.webSearchEnabled,
		}),
		allowedFetchUrls,
		webFetchCache: { userId: identityUser?._id as import("mongodb").ObjectId | undefined },
		playwrightReachable,
		toolApprovalPolicy,
		...(autoReview ? { autoReview: true } : {}),
		approvedTools,
		artifactsOverride,
		modelArtifacts: {
			supportsArtifacts: model.supportsArtifacts,
			supportsTools: modelSupportsTools,
			artifactsMode: model.artifactsMode,
		},
		toolsEnabled: artifactToolsEnabled,
		artifactTurnBlocks,
		...(delegation ? { delegation } : {}),
		...(delegation && locals?.user && backgroundTasksEnabled()
			? { backgroundTasks: true as const }
			: {}),
		// A scheduled run has nobody to park on: its sandbox and questions are withheld, and
		// it never proposes a schedule of its own.
		...(locals?.scheduledRun ? { unattended: true } : {}),
		...(locals?.user && schedulesEnabled() ? { scheduling: { timezone: locals.timezone } } : {}),
		...(agentSessions ? { agentSessions } : {}),
	});
	// Skills (Phase 1, ADR 0072): the `load_skill` builtin joins when the
	// turn has any enabled skill, so the model loads a body mid-turn through
	// the normal tool flow. The result is prompt text the model reads next
	// round — skill content never reaches an exec API, and Python runs only
	// where the model puts the procedure, client-side, through the existing
	// sandbox tools.
	{
		const { includeSkillLoadBuiltin } = await import("#lib/server/skills/service.ts");
		const skillsUserId = locals?.user?._id;
		await includeSkillLoadBuiltin(builtinTools, skillsUserId);
	}
	// Built here so it spans the turn's rounds; chained below, once the tool
	// mapping the schema check reads exists.
	const repeatedCallGuard = createRepeatedCallGuard();
	// Also spans the turn: a tool that failed the same way twice is not called
	// again this turn, whatever arguments the model writes for it.
	const toolBlocker = createToolBlocker();

	// The connectors this turn may use (ADR 0104): resolved on the server from the deployment's
	// policies, this person's switches and what the conversation has loaded. The route and the
	// sweepers already did that and attached it; a caller that did not gets it resolved here.
	let turnMcp = locals?.mcp;
	if (!turnMcp) {
		try {
			turnMcp = await mcpLocalsFor(conv, identityUser?._id);
		} catch (err) {
			logger.warn({ err: String(err) }, "[mcp] connectors could not be resolved; none this turn");
		}
	}
	const turnConnectors = turnMcp?.connectors ?? [];

	// What may be called of a server this turn: public HTTPS only, plus the per-server header
	// overlays. Applied to the connectors loaded at the start and again to each one loaded later.
	const prepareServers = (input: ResolvedServer[]): McpServerConfig[] =>
		callableServers(input, locals?.token);

	// The servers loaded now: always loaded, then what the conversation loaded earlier. The
	// rest are lines for the assistant (`load_tools`), and nothing contacts them until then.
	// Changed in place as connectors are loaded, so dispatch and sub-agents see the new ones.
	const servers: McpServerConfig[] = prepareServers(turnMcp?.servers ?? []);
	logger.debug(
		{
			loaded: servers.map((s) => s.name),
			catalogue: turnConnectors.filter((c) => !c.alwaysLoaded).map((c) => c.name),
		},
		"[mcp] connectors for this turn"
	);

	// `load_tools` is offered whenever there is a connector the assistant can load, loaded
	// already or not, so the tool list does not change from one turn to the next.
	let connectorRuntime: TurnConnectorRuntime | undefined;
	if (turnConnectors.some((c) => !c.alwaysLoaded)) {
		builtinTools.push(
			createLoadToolsBuiltin({
				get version() {
					return connectorRuntime?.version ?? 0;
				},
				load: async (names) => (connectorRuntime ? connectorRuntime.load(names) : []),
			})
		);
	}

	logger.debug(
		{ count: servers.length, servers: servers.map((s) => s.name) },
		"[mcp] servers configured"
	);
	if (shouldSkipMcpFlow(servers.length, builtinTools.length)) {
		return "not_applicable";
	}

	// Gate MCP flow based on model tool support (aggregated) with user override.
	// The override wins in both directions: an explicit `false` skips the flow
	// for a tools-advertised model, `true` runs it for one that is not.
	try {
		const supportsTools = Boolean(model.supportsTools);
		const toolsEnabled = forceTools ?? supportsTools;
		logger.debug(
			{
				model: model.id ?? model.name,
				supportsTools,
				forceTools,
				toolsEnabled,
			},
			"[mcp] tools gate evaluation"
		);
		if (!toolsEnabled) {
			logger.info(
				{ model: model.id ?? model.name },
				"[mcp] tools disabled for model; skipping MCP flow"
			);
			return "not_applicable";
		}
	} catch {
		// If anything goes wrong reading the flag, proceed (previous behavior)
	}

	const resolveFileRef = buildImageRefResolver(messages);
	const imageOptions = imageProcessorOptionsFor(model);
	const imageProcessor = makeImageProcessor(imageOptions);
	// One budget for the whole request: the attachments' images are fitted first (and say what they came
	// to), and each round's tool pictures get what is left, never less than a small floor.
	const imageStats = { bytes: 0 };
	const historyProcessor = makeImageProcessor(historyImageOptions(imageOptions));
	const imageTotalBytes = imageOptions.totalBudgetMB * 1000 * 1000;

	// Declared outside the try so the catch can see it: whether the user has been shown
	// anything for this turn, which decides whether a failure is recoverable.
	let producedOutput = false;

	try {
		// Only the loaded connectors are listed (cached per server). The rest are lines for the
		// assistant and cost no connection (ADR 0104).
		const {
			tools: mcpTools,
			mapping,
			unavailable: unlisted = [],
		} = await getOpenAiToolsForMcp(servers, {
			signal: abortSignal,
		});
		// An MCP tool that collides with a builtin name is dropped: dispatch checks
		// builtins first, so the MCP twin would be advertised but unreachable.
		const builtinNames = new Set(builtinTools.map((tool) => tool.name));
		const collisions = mcpTools.filter((tool) => builtinNames.has(tool.function.name));
		if (collisions.length > 0) {
			logger.warn(
				{ dropped: collisions.map((tool) => tool.function.name) },
				"[mcp] dropped MCP tools shadowed by builtin tools"
			);
		}
		// The Hub tools whose real interface is a grammar in prose misfire the
		// same way whoever is calling them. See mcp/schemaRepair.ts for what the
		// traces showed.
		const shapedMcpTools = withRepairedToolSchemas(mcpTools, mapping, servers);
		// Cheapest first: a repeat of a call that already failed the same way,
		// then arguments that cannot satisfy the tool's own schema.
		const guard = [repeatedCallGuard, createSchemaPreflightGuard(mapping)].reduce(composeGuards);
		const oaTools = [
			...builtinTools.map((tool) => tool.definition),
			...shapedMcpTools.filter((tool) => !builtinNames.has(tool.function.name)),
		];
		let advertisedToolNames = oaTools.map((tool) => tool.function.name);
		// The note about PDFs the user edited names the tool of this turn that reads them.
		const readsPdf = [
			...(documentCapabilities?.formats.pdf?.outline ? [DOC_OUTLINE_TOOL_NAME] : []),
			...(documentCapabilities?.formats.pdf?.read ? [DOC_READ_TOOL_NAME] : []),
			DOC_EXTRACT_TOOL_NAME,
			LOOK_DOC_TOOL_NAME,
		].find((name) => builtinNames.has(name));
		const pdfEdits = await pdfEditsNote?.(readsPdf ?? null);
		const turnContext = [givenTurnContext, pdfEdits].filter(Boolean).join("\n\n") || undefined;
		// What the model reads of the managed Playwright server's page text (ADR 0144 section 5):
		// old snapshots replaced by a note, a huge one cut. A pure function of the messages, applied
		// to every request, so a later turn's rebuilt history gets the same prefix; what is stored,
		// shown and parsed (downloads, the gate's refs) stays whole. `mapping` and `servers` are
		// appended to as connectors load, so the lookup is made per call.
		const forModel = (messages: ChatCompletionMessageParam[]): ChatCompletionMessageParam[] =>
			trimPlaywrightPageText(messages, playwrightToolOf(mapping, servers));
		// The turn's connectors, loaded on demand. It changes `servers`, `mapping`, `oaTools` and
		// `shapedMcpTools` in place, appending, so the request's start does not change.
		connectorRuntime = createConnectorRuntime({
			connectors: turnConnectors,
			blocked: turnMcp?.blocked ?? [],
			loadedKeys: turnMcp?.loadedKeys ?? [],
			servers,
			mapping,
			tools: oaTools,
			mcpTools: shapedMcpTools,
			builtinNames,
			prepare: prepareServers,
			list: (list) => getOpenAiToolsForMcp(list, { signal: abortSignal }),
			repair: withRepairedToolSchemas,
			persist: async (keys) => {
				await collections.conversations.updateOne(
					{ _id: conv._id },
					{ $addToSet: { loadedConnectors: { $each: keys } } }
				);
				conv.loadedConnectors = [...new Set([...(conv.loadedConnectors ?? []), ...keys])];
			},
			onLoaded: () => {
				advertisedToolNames = oaTools.map((tool) => tool.function.name);
				logToolDefinitionSize("after load_tools");
			},
		});
		// How big the tool definitions are, so a deployment can see what loading on demand saves
		// (characters, and a rough token count of one per four characters).
		const logToolDefinitionSize = (when: string) => {
			const chars = JSON.stringify(oaTools).length;
			logger.info(
				{
					when,
					toolCount: oaTools.length,
					toolDefinitionChars: chars,
					toolDefinitionTokensEstimate: Math.ceil(chars / 4),
					catalogueCount: turnConnectors.filter((c) => !c.alwaysLoaded).length,
					loadedConnectors: connectorRuntime?.loadedKeys().length ?? 0,
				},
				"[mcp] tool definition size"
			);
		};
		logToolDefinitionSize("turn start");
		try {
			logger.info(
				{ toolCount: oaTools.length, toolNames: oaTools.map((t) => t.function.name) },
				"[mcp] openai tool defs built"
			);
		} catch {}
		if (oaTools.length === 0) {
			logger.warn({}, "[mcp] zero tools available after listing; skipping MCP flow");
			return "not_applicable";
		}

		const { OpenAI } = await import("openai");

		// Capture provider header (x-inference-provider) from the upstream OpenAI-compatible server.
		let providerHeader: string | undefined;
		const captureProviderFetch = async (
			input: RequestInfo | URL,
			init?: RequestInit
		): Promise<Response> => {
			const res = await gatewayFetch(input, withoutContentLength(init));
			const p = res.headers.get("x-inference-provider");
			if (p && !providerHeader) providerHeader = p;
			return res;
		};

		const openai = new OpenAI({
			apiKey: appConfig.OPENAI_API_KEY || "sk-",
			baseURL: appConfig.OPENAI_BASE_URL,
			// The wait for response headers; the idle watchdog covers the stream after.
			timeout: streamIdleTimeoutMs(),
			fetch: guardReasoningEffort(captureProviderFetch),
			defaultHeaders: {
				// Which group pays, when the person chose one (ADR 0061). The
				// gateway bills the tool loop's completions like any other, so
				// leaving this off would silently bill the default.
				...billToHeader(locals?.billingOrganization),
				// Asks the gateway for the redaction summary (and the values, when
				// the user opted in), reported on each call's usage chunk.
				...redactionRequestHeaders(locals),
				// Labels each call with the turn, so its cost can be read once the
				// gateway has settled it (turnCost.ts).
				...turnTagHeader(messageId, conv._id),
			},
		});
		// Numbers for the answer's info dot, summed over every call of this turn.
		const turnStats = new TurnStatsCollector({ model: model.displayName });

		const mmEnabled = forceMultimodal ?? model.multimodal;
		logger.info(
			{
				model: model.id ?? model.name,
				mmEnabled,
				toolCount: oaTools.length,
				hasUserToken: Boolean(locals?.token),
			},
			"[mcp] starting completion with tools"
		);
		// Whether this model may be sent reasoning_content at all: the per-user
		// override wins in both directions, else the model's policy decides — on
		// by default, off only for a blocklisted family (see reasoningPolicy.ts).
		//
		// Governs the in-loop echo below as well as cross-turn replay, because
		// emitting reasoning and accepting it back are different things: at least
		// one provider rejects the field outright rather than ignoring it.
		//
		//   HTTP 400 messages.2.assistant.reasoning_content: property
		//   'messages.2.assistant.reasoning_content' is unsupported
		//
		// Nothing is invented by defaulting on — reasoning is only echoed when
		// the model actually produced it, so a non-reasoning model is unaffected
		// either way.
		const mayEchoReasoning = reasoningOverride ?? model.preservesReasoning !== false;

		// Hoisted above the message prep so the history budget can reserve the
		// reply allowance this request will actually ask for.
		const parameters = {
			...model.parameters,
		} as Record<string, unknown>;
		const maxTokens =
			(parameters?.max_tokens as number | undefined) ??
			(parameters?.max_new_tokens as number | undefined) ??
			(parameters?.max_completion_tokens as number | undefined);
		const targetContextLength = model.contextLength;

		const userTimezone = locals?.timezone;
		let messagesOpenAI: ChatCompletionMessageParam[] = await prepareMessagesWithFiles(
			messages,
			imageProcessor,
			mmEnabled,
			{
				imageBudget: { bytes: imageTotalBytes, historyProcessor, stats: imageStats },
				replayToolHistory: true,
				attachReasoning: mayEchoReasoning,
				// The model serving THIS turn: gates reasoning_content to only
				// replay onto its own producer. Tool schemas are prepended after
				// this returns, which is part of what CONTEXT_RESERVE_TOKENS
				// holds back.
				currentProducerModel: model.id ?? model.name,
				contextLengthTokens: targetContextLength,
				maxOutputTokens: maxTokens,
				timezone: userTimezone,
				// The exact time rides on the latest user message, not in the system prompt.
				now: new Date(),
				turnContext,
				codeToolOffered: oaTools.some((tool) => tool.function.name === EXECUTE_CODE_TOOL_NAME),
				delegateToolOffered: oaTools.some((tool) => tool.function.name === DELEGATE_TOOL_NAME),
				viewImageToolOffered: oaTools.some((tool) => tool.function.name === VIEW_IMAGE_TOOL_NAME),
				// Past artifact operations as one-line notes, the current versions at the tail.
				...(artifactsEnabled
					? {
							artifactHistory: {
								mode: artifactsMode,
								pruned: new Set(conv.prunedArtifactVersions ?? []),
							},
						}
					: {}),
			}
		);
		const toolPreprompt = buildToolPreprompt(oaTools, userTimezone, builtinTools, {
			artifacts: artifactsEnabled && artifactsMode === "tags",
			artifactsMode,
			fileRefs: true,
		});
		const prepromptPieces: string[] = [];
		// The administrator's instructions are the first thing the model reads,
		// ahead of the tool contract, and stable between turns. `preprompt` carries
		// the same block at its start (the tool-free path uses it there), so take
		// it off that copy rather than send it twice.
		let userPreprompt = preprompt;
		if (adminInstructions?.trim()) {
			prepromptPieces.push(adminInstructions.trim());
			if (typeof userPreprompt === "string" && userPreprompt.startsWith(adminInstructions)) {
				userPreprompt = userPreprompt.slice(adminInstructions.length).replace(/^\s+/, "");
			}
		}
		// Fixed text after the administrator's block: tool output is data (untrusted.ts).
		prepromptPieces.push(UNTRUSTED_SYSTEM_LINE);
		if (toolPreprompt.trim().length > 0) {
			prepromptPieces.push(toolPreprompt);
		}
		// One line for each connector the assistant can load (ADR 0104).
		const catalogNotice = connectorCatalogNotice(turnConnectors);
		if (catalogNotice) prepromptPieces.push(catalogNotice);
		// The user's browser, when this turn has one loaded (ADR 0144): said once, plainly, so a request
		// to look at or do something on a site leads to browser_* calls with no coaxing.
		const browserServer = servers.find((s) => isPlaywrightConfig(s));
		if (browserServer) {
			prepromptPieces.push(
				`BROWSER: the user has a browser on their computer ("${browserServer.name}"). When they ask you to look something up on a website, open a page, read it or do something there, use its browser_* tools (start with browser_navigate, then browser_snapshot) instead of answering from memory; they are asked before anything that commits. Use browser_evaluate only to read or compute from the page; act on the page through clicks, typing, selects and uploads (the actions the user approves), never through a script.`
			);
		}
		if (typeof userPreprompt === "string" && userPreprompt.trim().length > 0) {
			prepromptPieces.push(userPreprompt);
		}
		// Connectors left out before the turn (no credential) and those whose
		// listing failed just now, deduplicated by name. After the prompts above:
		// it changes from turn to turn, so everything before it stays a stable prefix.
		const notLoaded = new Map<string, { name: string; reason: string }>();
		const requestUnavailable = turnMcp?.unavailable ?? [];
		for (const entry of [...requestUnavailable, ...unlisted]) notLoaded.set(entry.name, entry);
		const unavailableNotice = unavailableConnectorsNotice([...notLoaded.values()]);
		if (unavailableNotice) {
			logger.info({ unavailable: [...notLoaded.keys()] }, "[mcp] connectors unavailable this turn");
			prepromptPieces.push(unavailableNotice);
		}
		const mergedPreprompt = prepromptPieces.join("\n\n");
		const hasSystemMessage = messagesOpenAI.length > 0 && messagesOpenAI[0]?.role === "system";
		if (hasSystemMessage) {
			if (mergedPreprompt.length > 0) {
				const existing = messagesOpenAI[0].content ?? "";
				const existingText = typeof existing === "string" ? existing : "";
				messagesOpenAI[0].content = mergedPreprompt + (existingText ? "\n\n" + existingText : "");
			}
		} else if (mergedPreprompt.length > 0) {
			messagesOpenAI = [{ role: "system", content: mergedPreprompt }, ...messagesOpenAI];
		}

		// Tail-injected once per turn; within the turn, freshness travels in the tool
		// results. Gated on the tool being offered so a stale plan can't tell the model
		// to call a tool it doesn't have.
		if (conv.plan && builtinTools.some((tool) => tool.name === PLAN_TOOL_NAME)) {
			messagesOpenAI = injectPlanState(messagesOpenAI, conv.plan);
		}

		// Work around servers that reject `system` role
		if (
			typeof appConfig.OPENAI_BASE_URL === "string" &&
			appConfig.OPENAI_BASE_URL.length > 0 &&
			(appConfig.OPENAI_BASE_URL.includes("hf.space") ||
				appConfig.OPENAI_BASE_URL.includes("gradio.app")) &&
			messagesOpenAI[0]?.role === "system"
		) {
			messagesOpenAI[0] = { ...messagesOpenAI[0], role: "user" };
		}

		const stopSequences =
			typeof parameters?.stop === "string"
				? parameters.stop
				: Array.isArray(parameters?.stop)
					? (parameters.stop as string[])
					: undefined;

		const modelId = model.id ?? model.name;

		const completionBase: Omit<
			ChatCompletionCreateParamsStreaming,
			"messages" | "reasoning_effort"
		> & {
			reasoning_effort?: SdkEffort;
		} = {
			model: modelId,
			stream: true,
			temperature: typeof parameters?.temperature === "number" ? parameters.temperature : undefined,
			top_p: typeof parameters?.top_p === "number" ? parameters.top_p : undefined,
			frequency_penalty:
				typeof parameters?.frequency_penalty === "number"
					? parameters.frequency_penalty
					: typeof parameters?.repetition_penalty === "number"
						? parameters.repetition_penalty
						: undefined,
			presence_penalty:
				typeof parameters?.presence_penalty === "number" ? parameters.presence_penalty : undefined,
			stop: stopSequences,
			max_tokens: typeof maxTokens === "number" ? maxTokens : undefined,
			tools: oaTools,
			tool_choice: "auto",
			// The SDK types only the levels OpenAI knows; the wire guard (reasoningEffort.ts) owns what a model takes.
			...(reasoningEffort ? { reasoning_effort: reasoningEffort as SdkEffort } : {}),
		};

		// Sub-agent builtins run nested tool loops and need the request plumbing
		// this turn resolved — client, sampling params, the listed MCP tools —
		// which only exists here. Their definitions and enablement stay in
		// builtinTools/; only the runtime binding lives at the call site, and it
		// is the same binding for all of them.
		const nestedAgentDeps = {
			openai,
			completionBase,
			// Every sub-agent model call reports here, so the turn's tokens count them.
			reportUsage: (report: CallReport) => turnStats.reportSubAgent(report),
			requestHeaders: {
				"ChatUI-Conversation-ID": conv._id.toString(),
				// Like the main model's calls: a sub-agent's spend belongs to this turn and to the
				// same billing group (browse, delegates, the sandbox and the rest all use these).
				...billToHeader(locals?.billingOrganization),
				...turnTagHeader(messageId, conv._id),
				...(appConfig.USE_USER_TOKEN && locals?.token
					? { Authorization: `Bearer ${locals.token}` }
					: {}),
			},
			servers,
			mapping,
			// A sub-agent that may call `load_tools` loads for the whole conversation.
			connectors: connectorRuntime,
			// Repaired, not raw: the sandbox sub-agent is the heaviest caller of the
			// hf_sandbox_* grammar these rewrites exist for.
			mcpTools: shapedMcpTools,
			hostBuiltinTools: builtinTools,
			contextLengthTokens: targetContextLength,
			// A sub-agent uses what this conversation already approved. For the rest it pauses and asks
			// through this turn's card, which parks (ADR 0147); a scheduled run has nobody to ask, so
			// there it is refused.
			// What the user asked, for the reviewer of a helper's calls (ADR 0156).
			reviewUserMessages,
			toolApproval: {
				policy: gatePolicy,
				approvedTools,
				relay: gatePolicy === "manual" && !locals?.scheduledRun,
				...(toolReviewer ? { reviewer: toolReviewer } : {}),
				...(locals?.scheduledRun && !locals.scheduledRun.parkApprovals ? { unattended: true } : {}),
			},
			// A delegate of this turn shares the turn's hold on the browser: it is not another task.
			browserLeases,
		};
		const nestedAgentNames = new Set<string>();
		for (const tool of builtinTools) {
			if (isNestedAgentTool(tool)) {
				tool.bind(nestedAgentDeps);
				nestedAgentNames.add(tool.name);
			}
		}

		// A turn resumed after the person answered a helper's approval: the helpers carry on first,
		// and their results are written to the turn before the model is asked anything.
		if (resumeSubAgentsOnly) {
			if (messageId) {
				yield* resumeAnsweredSubAgents({
					conversationId: conv._id,
					messageId,
					generationId,
					tools: builtinTools,
					abortSignal,
				});
			}
			return "completed";
		}

		const parseArgs = parseToolArguments;

		const processToolOutput = (
			text: string
		): {
			annotated: string;
			sources: { index: number; link: string }[];
		} => ({ annotated: text, sources: [] });

		const maxToolRounds = MAX_TOOL_ROUNDS;
		const turnStartedAt = Date.now();
		/** The limit that ended the tool phase, when one did. */
		let hitLimit: TurnLimit | undefined;

		let lastAssistantContent = "";
		let streamedContent = false;
		// Whether the CLIENT currently has an unbalanced think opener. Diverges
		// from the round's merger once tool-call deltas stop the content stream: the close
		// may then land only in lastAssistantContent, and a client left with an
		// unclosed block renders that reasoning as still streaming for the rest
		// of the turn.
		let clientThinkOpen = false;
		let truncatedToolCallRetries = 0;
		let cutAnswerRetries = 0;
		let leakedToolCallRetries = 0;
		// Rounds that ran tool calls. Gates the empty-final-round rescue: without
		// tools in the turn there is nothing to answer "with what you have", and
		// the cut-answer retry below already covers it.
		let roundsWithTools = 0;
		// Recovered execute_code calls this run has already dispatched — bounded by
		// MAX_RECOVERED_EXECUTE_CODE_CALLS, which is why the counter exists at all.
		let recoveredExecuteCodeCalls = 0;
		// For the leaked-markup check: only names that are really callable this
		// run can make "<name" in a final answer mean a call that never happened.
		/**
		 * The turn's last resort, run when it would otherwise end without an
		 * answer: one completion with the tools taken away and a short
		 * instruction to answer with what it has, streamed like a tool round.
		 * Every tool result already produced stays in the conversation. Returns
		 * what the model wrote, or null when the request itself failed; a stream
		 * that dies mid-way returns what arrived, so a partial answer still
		 * beats the canned fallback.
		 */
		const answerWithoutTools = async function* (
			instruction: string = ANSWER_NOW_INSTRUCTION
		): AsyncGenerator<MessageUpdate, string | null> {
			// Pictures from look_doc ride along unless the endpoint already refused them this turn.
			const rescueMessages = (): ChatCompletionMessageParam[] => [
				...forModel(pictureState.unavailable ? withoutPictures(messagesOpenAI) : messagesOpenAI),
				{ role: "user" as const, content: instruction },
			];
			const request: ChatCompletionCreateParamsStreaming = {
				...completionBase,
				tools: undefined,
				tool_choice: undefined,
				messages: rescueMessages(),
				stream_options: { include_usage: true },
			};
			const rescueCall = turnStats.begin();
			const rescueReq = linkedRequestSignal(abortSignal);
			let stream: Stream<ChatCompletionChunk>;
			try {
				const send = (req: ChatCompletionCreateParamsStreaming) =>
					withUpstreamRetry(
						() =>
							openai.chat.completions.create(req, {
								signal: rescueReq.signal,
								headers: {
									"ChatUI-Conversation-ID": conv._id.toString(),
									...(appConfig.USE_USER_TOKEN && locals?.token
										? { Authorization: `Bearer ${locals.token}` }
										: {}),
								},
							}),
						{
							signal: abortSignal,
							onBackoff: (attempt, delayMs, err) =>
								logger.warn(
									{ attempt, delayMs, err: String(err) },
									"[mcp] upstream failure on the no-tools answer; backing off"
								),
						}
					);
				try {
					stream = await send(request);
				} catch (err) {
					if (!isRejectedRequest(err) || !hasPictureMessage(messagesOpenAI)) throw err;
					logger.warn(
						{ model: model.id ?? model.name, status: (err as { status?: number }).status },
						"[mcp] the no-tools request with look_doc images was refused (400/413/422); retrying without them"
					);
					pictureState.unavailable = true;
					messagesOpenAI = withoutPictures(messagesOpenAI);
					stream = await send({ ...request, messages: rescueMessages() });
				}
			} catch (err) {
				logger.warn({ err: String(err) }, "[mcp] the no-tools answer request failed");
				return null;
			}
			const merger = createReasoningMerger();
			let text = "";
			try {
				for await (const chunk of withIdleTimeout(stream, { onIdle: rescueReq.abort })) {
					if (carriesReport(chunk)) rescueCall.absorb(chunk);
					const delta = chunk.choices?.[0]?.delta;
					if (!delta) continue;
					const combined = merger.push(deltaText(delta), deltaReasoning(delta));
					if (combined.length > 0) {
						rescueCall.token();
						text += combined;
						producedOutput = true;
						yield { type: MessageUpdateType.Stream, token: combined };
					}
					if (checkAborted()) return null;
				}
			} catch (err) {
				// A silent model is not "cut mid-stream": say so instead of serving half an answer.
				if (err instanceof StreamIdleError) throw err;
				logger.warn({ err: String(err) }, "[mcp] the no-tools answer was cut mid-stream");
			}
			text += merger.close();
			yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };
			return text;
		};

		/**
		 * Ends the turn through the no-tools call: its text is the answer when a
		 * person could read any of it, else `fallbackText` (what the last round
		 * wrote, if that was readable) or the canned message.
		 */
		const endWithAnswerWithoutTools = async function* (
			reason: "budget_exhausted" | "empty_final_round",
			rounds: number,
			lastRoundText: string,
			limit?: TurnLimit
		): AsyncGenerator<MessageUpdate, McpFlowResult> {
			logger.warn({ reason, rounds, limit }, "[mcp] answering without tools");
			if (limit) turnStats.markLimit(limit);
			const text = yield* answerWithoutTools(
				limit ? turnLimitInstruction(limit) : ANSWER_NOW_INSTRUCTION
			);
			if (checkAborted()) return "aborted";
			if (text !== null && visibleOf(text).length > 0) {
				yield { type: MessageUpdateType.FinalAnswer, text, interrupted: false };
				logger.info(
					{ reason, rounds, length: text.length },
					"[mcp] final answer emitted (no tools)"
				);
				return "completed";
			}
			const lastRoundReadable = visibleOf(lastRoundText).length > 0;
			const fallback = lastRoundReadable ? lastRoundText : m["chat.no_answer"]();
			if (!lastRoundReadable || !streamedContent) {
				yield { type: MessageUpdateType.Stream, token: fallback };
			}
			yield { type: MessageUpdateType.FinalAnswer, text: fallback, interrupted: false };
			logger.warn({ reason, rounds }, "[mcp] final answer is the fallback (no-tools call empty)");
			return reason === "budget_exhausted" ? "exhausted" : "completed";
		};

		for (let loop = 0; ; loop += 1) {
			// Check for abort at the start of each loop iteration
			if (checkAborted()) {
				logger.info({ loop }, "[mcp] aborting at start of loop iteration");
				return "aborted";
			}
			// The limits are checked between rounds, so a round in flight finishes.
			hitLimit =
				loop >= maxToolRounds
					? "rounds"
					: Date.now() - turnStartedAt >= MAX_TURN_MS
						? "time"
						: turnStats.mainTokens >= MAX_TURN_TOKENS
							? "tokens"
							: undefined;
			if (hitLimit) break;

			lastAssistantContent = "";
			streamedContent = false;
			// Per round: whitespace-only reasoning buffered but never flushed by a
			// non-blank delta never became part of a real trace.
			const reasoningMerger = createReasoningMerger();

			const completionRequest: ChatCompletionCreateParamsStreaming = {
				...completionBase,
				messages: messagesOpenAI,
				stream_options: { include_usage: true },
			};
			const roundCall = turnStats.begin();

			// A turn several productive rounds deep must not die on one throttled
			// request, or on a gateway that has no backend ready for a moment;
			// absorb what outlasts the SDK's quick retries.
			const roundReq = linkedRequestSignal(abortSignal);
			const startRound = (round: ChatCompletionCreateParamsStreaming) => {
				// Every round, whatever built its messages: a request ending on an assistant
				// message is a prefill, which recent Anthropic models reject with a 400.
				const request = {
					...round,
					messages: forModel(endOnUserTurn(round.messages, "tool-loop")),
				};
				return withUpstreamRetry(
					() =>
						openai.chat.completions.create(request, {
							signal: roundReq.signal,
							headers: {
								"ChatUI-Conversation-ID": conv._id.toString(),
								...(appConfig.USE_USER_TOKEN && locals?.token
									? { Authorization: `Bearer ${locals.token}` }
									: {}),
							},
						}),
					{
						signal: abortSignal,
						onBackoff: (attempt, delayMs, err) =>
							logger.warn(
								{ loop, attempt, delayMs, err: String(err) },
								"[mcp] upstream failure; backing off in-loop"
							),
					}
				);
			};
			let completionStream: Stream<ChatCompletionChunk>;
			try {
				completionStream = await startRound(completionRequest);
			} catch (err) {
				// A refused request (403) still says what the gateway did: the dot turns red.
				const refused = redactionFromError(err);
				if (refused) {
					roundCall.report = { redaction: refused };
					yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };
				}
				// A model or chat template that rejects pictures in a tool turn must not end the turn:
				// retry once without them, and offer none for the rest of the turn.
				if (!isRejectedRequest(err) || !hasPictureMessage(messagesOpenAI)) throw err;
				logger.warn(
					{
						model: model.id ?? model.name,
						status: (err as { status?: number }).status,
						err: String(err),
					},
					"[mcp] the request with look_doc images was refused (400/413/422); retrying without them"
				);
				pictureState.unavailable = true;
				messagesOpenAI = withoutPictures(messagesOpenAI);
				completionStream = await startRound({ ...completionRequest, messages: messagesOpenAI });
			}

			// If provider header was exposed, notify UI so it can render "via {provider}".
			if (providerHeader) {
				yield {
					type: MessageUpdateType.RouterMetadata,
					route: "",
					model: "",
					provider: providerHeader,
				};
				logger.debug({ provider: providerHeader }, "[mcp] provider metadata emitted");
			}

			const toolCallState: Record<number, { id?: string; name?: string; arguments: string }> = {};
			let firstToolDeltaLogged = false;
			let sawToolCall = false;
			let tokenCount = 0;
			let finishReason: string | null | undefined;
			// Streaming artifact preview: last emission per tool-call index, what
			// it carried, and whether the "Writing…" placeholder went out. Per
			// round — a new round brings new calls.
			const draftEmitAt: Record<number, number> = {};
			const lastDraftSig: Record<number, string> = {};
			const emptyDraftSent: Record<number, boolean> = {};
			// Throttle for ArtifactDraft emissions while arguments stream.
			const ARTIFACT_DRAFT_THROTTLE_MS = 250;
			const TOOL_DRAFT_INTERVAL_MS = 2000;
			// "Writing <tool>… N KB": per tool-call index, the argument bytes so far and the
			// last time a progress update went out (see TOOL_DRAFT_INTERVAL_MS).
			const argBytes: Record<number, number> = {};
			const toolDraftAt: Record<number, number> = {};
			// Any chunk is activity (content, reasoning, tool-call name or arguments, usage).
			// Once a tool call has a name the limit is the longer tool-call one: a model
			// writing a whole file into one call may be held back by the serving stack until
			// the call is complete.
			// A round that offered tools gets the longer limit from its start: some servers
			// (vLLM's Qwen4 tool parser, measured 2026-12-04) send no chunk at all, not even
			// the call's name, while a call's arguments are generated.
			const toolsOffered = (completionRequest.tools?.length ?? 0) > 0;
			const roundIdleLimit = () =>
				toolsOffered || Object.values(toolCallState).some((s) => s.name)
					? streamToolCallIdleTimeoutMs()
					: streamIdleTimeoutMs();
			for await (const chunk of withIdleTimeout(completionStream, {
				timeoutMs: roundIdleLimit,
				onIdle: roundReq.abort,
			})) {
				if (carriesReport(chunk)) roundCall.absorb(chunk);
				const choice = chunk.choices?.[0];
				// Before the delta guard: the terminal chunk can carry only a finish_reason.
				if (choice?.finish_reason) finishReason = choice.finish_reason;
				const delta = choice?.delta;
				if (!delta) continue;

				const chunkToolCalls = delta.tool_calls ?? [];
				if (chunkToolCalls.length > 0) {
					roundCall.token();
					sawToolCall = true;
					for (const call of chunkToolCalls) {
						const toolCall = call;
						const index = toolCall.index ?? 0;
						const current = toolCallState[index] ?? { arguments: "" };
						if (toolCall.id) current.id = toolCall.id;
						if (toolCall.function?.name) current.name = toolCall.function.name;
						if (toolCall.function?.arguments) {
							current.arguments += toolCall.function.arguments;
							argBytes[index] =
								(argBytes[index] ?? 0) + Buffer.byteLength(toolCall.function.arguments);
						}
						toolCallState[index] = current;
					}
					// Progress for a call being written, so a long one never looks hung: the
					// first time its name is known, then at most every TOOL_DRAFT_INTERVAL_MS.
					const draftNow = Date.now();
					for (const [indexStr, state] of Object.entries(toolCallState)) {
						if (!state.name) continue;
						const index = Number(indexStr);
						const last = toolDraftAt[index];
						if (last !== undefined && draftNow - last < TOOL_DRAFT_INTERVAL_MS) continue;
						toolDraftAt[index] = draftNow;
						yield {
							type: MessageUpdateType.ToolDraft,
							// The index, not the id: the id can arrive a chunk after the name.
							toolCallId: `index-${index}`,
							name: state.name,
							bytes: argBytes[index] ?? 0,
						};
					}
					if (!firstToolDeltaLogged) {
						try {
							const first =
								toolCallState[
									Object.keys(toolCallState)
										.map((k) => Number(k))
										.sort((a, b) => a - b)[0] ?? 0
								];
							logger.info(
								{ firstCallName: first?.name, hasId: Boolean(first?.id) },
								"[mcp] observed streamed tool_call delta"
							);
							firstToolDeltaLogged = true;
						} catch {}
					}
					// Streaming artifact preview (tool mode only): while an
					// `artifact` call's arguments stream in, emit a throttled
					// ArtifactDraft the panel shows as a growing block. The
					// executed call's canonical block replaces it; an `update`
					// draft (no content) renders as an "Editing…" placeholder,
					// and a call with no parsed args yet as "Writing…".
					if (artifactsMode === "tool") {
						const nowMs = Date.now();
						for (const [indexStr, state] of Object.entries(toolCallState)) {
							if (state.name !== ARTIFACT_TOOL_NAME || !state.id) continue;
							const index = Number(indexStr);
							// Throttle the parse, not only the emit: the arguments are
							// re-decoded from the start each time, so parsing on every
							// chunk would be quadratic over a long artifact.
							if (
								lastDraftSig[index] !== undefined &&
								nowMs - (draftEmitAt[index] ?? 0) < ARTIFACT_DRAFT_THROTTLE_MS
							) {
								continue;
							}
							const draft = extractArtifactDraft(state.arguments);
							if (!draft) {
								if (!emptyDraftSent[index]) {
									emptyDraftSent[index] = true;
									draftEmitAt[index] = nowMs;
									yield {
										type: MessageUpdateType.ArtifactDraft,
										toolCallId: state.id,
										content: "",
									};
								}
								continue;
							}
							const sig = JSON.stringify(draft);
							if (sig === lastDraftSig[index]) continue;
							const first = lastDraftSig[index] === undefined;
							if (!first && nowMs - (draftEmitAt[index] ?? 0) < ARTIFACT_DRAFT_THROTTLE_MS) {
								continue;
							}
							lastDraftSig[index] = sig;
							draftEmitAt[index] = nowMs;
							yield {
								type: MessageUpdateType.ArtifactDraft,
								toolCallId: state.id,
								...(draft.command ? { command: draft.command } : {}),
								...(draft.identifier ? { identifier: draft.identifier } : {}),
								...(draft.artifactType ? { artifactType: draft.artifactType } : {}),
								...(draft.title ? { title: draft.title } : {}),
								content: draft.content,
								...(draft.contentComplete ? { contentComplete: true } : {}),
							};
						}
					}
				}

				// Merge reasoning + content into a single combined token stream, mirroring
				// the OpenAI adapter so the UI can auto-detect think blocks.
				const combined = reasoningMerger.push(deltaText(delta), deltaReasoning(delta));

				if (combined.length > 0) {
					roundCall.token();
					lastAssistantContent += combined;
					if (!sawToolCall) {
						streamedContent = true;
						producedOutput = true;
						yield { type: MessageUpdateType.Stream, token: combined };
						tokenCount += combined.length;
						clientThinkOpen = reasoningMerger.open;
					} else if (clientThinkOpen && !reasoningMerger.open) {
						// The close landed in `combined` after tool-call deltas already
						// stopped the content stream. The client saw the opener, so it
						// must see the closer too, or it renders that reasoning block as
						// still streaming for the rest of the turn.
						yield { type: MessageUpdateType.Stream, token: THINK_CLOSE };
						clientThinkOpen = false;
					}
				}

				// Periodic abort check during streaming
				if (checkAborted()) {
					logger.info({ loop, tokenCount }, "[mcp] aborting during stream");
					return "aborted";
				}
			}
			logger.info(
				{ sawToolCalls: Object.keys(toolCallState).length > 0, tokens: tokenCount, loop },
				"[mcp] completion stream closed"
			);
			// Cumulative, after every call: the last one stands however the turn ends.
			yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };

			// Check abort after stream completes
			if (checkAborted()) {
				logger.info({ loop }, "[mcp] aborting after stream completed");
				return "aborted";
			}

			// Auto-close any unclosed think block so reasoning from this loop
			// doesn't swallow content from subsequent iterations.  The client-side
			// regex matches an opening think tag to end-of-string, so an unclosed block would
			// hide everything that follows.
			const closer = reasoningMerger.close();
			if (closer) {
				// Gate on what the client saw, not on streamedContent: a round can
				// stream content early and open the think block only after tool-call
				// deltas muted the stream — a bare closer then shows up as literal
				// text.
				if (clientThinkOpen) {
					yield { type: MessageUpdateType.Stream, token: closer };
					clientThinkOpen = false;
				}
				lastAssistantContent += closer;
			}

			// Final artifact drafts: the arguments are complete once the round's
			// stream ends, but the throttled loop above may have skipped the tail
			// — and the contentComplete flag with it — with no further chunk to
			// re-trigger a parse. Emit one last draft per artifact call so the
			// panel previews at argument completion, before the call executes.
			if (artifactsMode === "tool") {
				for (const [indexStr, state] of Object.entries(toolCallState)) {
					if (state.name !== ARTIFACT_TOOL_NAME || !state.id) continue;
					const index = Number(indexStr);
					const draft = extractArtifactDraft(state.arguments);
					if (!draft) continue;
					const sig = JSON.stringify(draft);
					if (lastDraftSig[index] === sig) continue;
					lastDraftSig[index] = sig;
					draftEmitAt[index] = Date.now();
					yield {
						type: MessageUpdateType.ArtifactDraft,
						toolCallId: state.id,
						...(draft.command ? { command: draft.command } : {}),
						...(draft.identifier ? { identifier: draft.identifier } : {}),
						...(draft.artifactType ? { artifactType: draft.artifactType } : {}),
						...(draft.title ? { title: draft.title } : {}),
						content: draft.content,
						...(draft.contentComplete ? { contentComplete: true } : {}),
					};
				}
			}

			let discardedTruncatedToolCalls = false;
			if (hasTruncatedToolCall(finishReason, Object.values(toolCallState))) {
				if (truncatedToolCallRetries < MAX_TRUNCATED_TOOL_CALL_RETRIES) {
					truncatedToolCallRetries += 1;
					logger.warn(
						{ loop, attempt: truncatedToolCallRetries },
						"[mcp] tool call truncated by the output limit; retrying"
					);
					const visibleContent = lastAssistantContent.replace(thinkBlockPattern("g"), "").trim();
					messagesOpenAI = [
						...messagesOpenAI,
						// Not optional: a tool-only response leaves no visible content, and
						// without this turn the nudge below is a second consecutive user
						// message, which providers enforcing alternating roles reject —
						// failing the very retry meant to recover the call.
						{
							role: "assistant" as const,
							content: visibleContent || "(Tool call cut off by the output limit.)",
						},
						{
							role: "user" as const,
							// This flow always runs inside a conversation, so `$file` references resolve.
							content: truncatedToolCallNudge(true),
						},
					];
					continue;
				}
				discardedTruncatedToolCalls = true;
				logger.warn({ loop }, "[mcp] tool call truncated repeatedly; answering without running it");
			}

			// Recovery: the round produced no real tool calls, but the model wrote
			// the execute_code call as markup in its reply. Recorded live
			// (2026-09-15, glm-5.3-flash): the same prompt made a real tool call in
			// one conversation and, in the next, leaked the markup twice across two
			// turns — the leaked-markup correction below fired and did not help,
			// because a model that re-invents the syntax cannot be corrected into
			// compliance. Parsing the block out and dispatching it as an ordinary
			// tool call is the only fallback that gets that model the result;
			// everything downstream (parking row, card, cap, resume) is the
			// standard path. The guards — offered tool, well-formed block, not
			// inside a fence or code span, exactly one, once per run — live in
			// recoverLeakedExecuteCodeCall, because a false positive runs code the
			// model never meant to run.
			const recoveredExecuteCodeCall =
				!discardedTruncatedToolCalls &&
				Object.keys(toolCallState).length === 0 &&
				recoveredExecuteCodeCalls < MAX_RECOVERED_EXECUTE_CODE_CALLS
					? recoverLeakedExecuteCodeCall({
							content: stripThink(lastAssistantContent),
							toolOffered: advertisedToolNames.includes(EXECUTE_CODE_TOOL_NAME),
						})
					: undefined;

			if (
				!discardedTruncatedToolCalls &&
				(Object.keys(toolCallState).length > 0 || recoveredExecuteCodeCall)
			) {
				// If any streamed call is missing id, perform a quick non-stream retry to recover full tool_calls with ids
				const missingId = Object.values(toolCallState).some((c) => c?.name && !c?.id);
				let calls: NormalizedToolCall[];
				if (recoveredExecuteCodeCall && Object.keys(toolCallState).length === 0) {
					calls = [recoveredExecuteCodeCall];
					recoveredExecuteCodeCalls += 1;
					logger.warn(
						{ loop },
						"[mcp] execute_code call recovered from reply markup; dispatching it as a real call"
					);
				} else if (missingId) {
					logger.debug(
						{ loop },
						"[mcp] missing tool_call id in stream; retrying non-stream to recover ids"
					);
					// Same absorption as the streaming call above: this recovery
					// request is mid-round, where a surfaced failure costs the whole turn.
					const nonStream = await withUpstreamRetry(
						() =>
							openai.chat.completions.create(
								{
									...completionBase,
									messages: forModel(endOnUserTurn(messagesOpenAI, "tool-loop")),
									stream: false,
								},
								{
									signal: abortSignal,
									headers: {
										"ChatUI-Conversation-ID": conv._id.toString(),
										...(appConfig.USE_USER_TOKEN && locals?.token
											? { Authorization: `Bearer ${locals.token}` }
											: {}),
									},
								}
							),
						{
							signal: abortSignal,
							onBackoff: (attempt, delayMs, err) =>
								logger.warn(
									{ loop, attempt, delayMs, err: String(err) },
									"[mcp] upstream failure on id recovery; backing off in-loop"
								),
						}
					);
					const recoveryCall = turnStats.begin();
					recoveryCall.absorb(nonStream);
					yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };
					const tc = functionToolCalls(nonStream.choices?.[0]?.message?.tool_calls);
					calls = tc.map((t) => ({
						id: t.id,
						name: t.function?.name ?? "",
						arguments: t.function?.arguments ?? "",
					}));
				} else {
					calls = Object.values(toolCallState)
						.map((c) => (c?.id && c?.name ? c : undefined))
						.filter(Boolean)
						.map((c) => ({
							id: c?.id ?? "",
							name: c?.name ?? "",
							arguments: c?.arguments ?? "",
						})) as NormalizedToolCall[];
				}

				// Include the assistant message with tool_calls so the next round
				// sees both the calls and their outputs, matching MCP branch behavior.
				const toolCalls: ChatCompletionMessageFunctionToolCall[] = calls.map((call) => ({
					id: call.id,
					type: "function",
					function: { name: call.name, arguments: call.arguments },
				}));

				// Move think content out of `content` and echo it back as
				// `reasoning_content`: preserved-thinking models (e.g. Kimi K2/K3)
				// condition their next tool round on prior reasoning and degrade
				// when it's dropped; other providers ignore the field.
				const thinkParts: string[] = [];
				const assistantContentForToolMsg = lastAssistantContent.replace(
					thinkBlockCapturePattern("g"),
					(_match, inner: string) => {
						thinkParts.push(inner);
						return "";
					}
				);
				// Trim only to TEST for emptiness — the joined value itself must stay
				// byte-exact once it's echoed back and persisted: vendors documenting
				// preserved thinking (e.g. Z.ai's "must return the complete,
				// unmodified reasoning_content") can condition on or cache against the
				// exact bytes, so stripping whitespace here would send a corrupted
				// trace on the next round/turn.
				const reasoningForToolMsg = thinkParts.join("\n");
				// `content` is always present — text when a preamble was streamed,
				// else null. Omitting the key entirely reads as `undefined` on
				// OpenAI-compatible backends that validate presence (llmbase 400s:
				// "messages[2].content must be a string, array, or null"), and an
				// empty string breaks the other kind that 400s on "" next to
				// tool_calls. null is the OpenAI-canonical shape for a tool-call turn
				// and satisfies both.
				const assistantToolMessage: ChatCompletionMessageParam & { reasoning_content?: string } = {
					role: "assistant",
					// Never the raw calls: one unparseable payload in the history 400s
					// every later request of this turn. See withParseableArguments.
					tool_calls: withParseableArguments(toolCalls),
					content: assistantContentForToolMsg.trim().length > 0 ? assistantContentForToolMsg : null,
					// Gated by mayEchoReasoning — see where it is defined. Still
					// persisted below regardless of the gate: recording what the model
					// thought is inert, and only sending it can break a request.
					...(mayEchoReasoning && reasoningForToolMsg.trim().length > 0
						? { reasoning_content: reasoningForToolMsg }
						: {}),
				};

				// A call to a tool of a connector that is not loaded loads it, then runs, rather than
				// failing: the assistant knows the tool name from its list.
				const autoLoads =
					(await connectorRuntime?.loadForCalls(calls.map((call) => call.name))) ?? [];
				// A tool name more than one unloaded connector offers is not guessed at: the call fails
				// with the choice, and the model loads the one it means.
				const unknownToolNotes = Object.fromEntries([
					// A known builtin this turn does not offer is unavailable, not unknown.
					...Object.entries(
						notOfferedNotes(
							new Set(builtinTools.map((tool) => tool.name)),
							agentToolsWhy
								? Object.fromEntries([...AGENT_SESSION_TOOL_NAMES].map((n) => [n, agentToolsWhy]))
								: {}
						)
					),
					...autoLoads
						.filter((report) => report.status === "ambiguous")
						.map((report) => [
							report.name,
							`${report.name} is offered by more than one connector (ambiguous: ${
								"candidates" in report ? report.candidates.join(", ") : ""
							}). Call load_tools with the one you mean, then call it again.`,
						]),
				]);
				// What the reviewer is told about this round's calls: the model's own line before them.
				reviewRun.explanation = assistantContentForToolMsg.trim();
				const exec = executeToolCalls({
					calls,
					unknownToolNotes,
					mapping,
					servers,
					parseArgs,
					resolveFileRef,
					toPrimitive,
					processToolOutput,
					abortSignal,
					// Persisted on the round's first Call update so history replay
					// can re-attach this round's reasoning and preamble text to its
					// own message instead of moving them onto the final answer.
					roundReasoning: reasoningForToolMsg,
					roundContent: assistantContentForToolMsg,
					elicitation: { conversationId: conv._id, generationId, messageId },
					// A parked call resumes with no request behind it, so the identity it
					// should act as has to be recorded now, while there still is one.
					owner: {
						userId: locals?.user?._id,
						sessionId: locals?.sessionId,
					},
					browserLeases,
					...(locals?.token ? { gatewayToken: locals.token } : {}),
					builtinTools,
					// Code mode (ADR 0141): a code run may call this turn's tools, the set the model was sent.
					...(codeModeAvailable() ? { toolDefinitions: oaTools } : {}),
					guard,
					toolBlocker,
					// Pictures a tool returns are fitted to the same image limits as the user's attachments.
					imageProcessor,
					imageBudget: {
						bytes: remainingImageBudget(imageTotalBytes, imageStats.bytes),
						historyProcessor,
					},
					// The pre-call checkpoint (ADR 0075): every MCP call is gated the
					// same way `web_fetch` already is, under the policy resolved above.
					toolApproval: {
						policy: gatePolicy,
						approvedTools,
						...(toolReviewer ? { reviewer: toolReviewer } : {}),
						webFetchAllowedUrls: allowedFetchUrls,
						...(imageGeneration?.askFirst ? { askBeforeImages: true } : {}),
						// Nobody to ask: a call that needs approval is refused, as a sub-agent's is.
						// (A woken chat parks on a card instead: its person is told by push.)
						...(locals?.scheduledRun && !locals.scheduledRun.parkApprovals
							? { unattended: true }
							: {}),
					},
				});
				let toolMsgCount = 0;
				let toolRunCount = 0;
				let subAgentCallsSeen = turnStats.subAgentCallCount;
				// Stop is noticed by polling the abort record, and the loop only polls
				// as events arrive. A sub-agent can sit in one model call for a long
				// time, so while one runs the poll also runs on a timer, which is
				// what lets Stop reach every sub-agent through the shared signal.
				const stopWatch = calls.some((call) => nestedAgentNames.has(call.name))
					? setInterval(() => {
							checkAborted();
						}, 500)
					: undefined;
				try {
					for await (const event of exec) {
						// Sub-agent usage lands while a tool runs (a browse task can run for
						// minutes): send the cumulative stats as it grows, not only after the round.
						if (turnStats.subAgentCallCount !== subAgentCallsSeen) {
							subAgentCallsSeen = turnStats.subAgentCallCount;
							yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };
						}
						if (event.type === "update") {
							producedOutput = true;
							yield event.update;
						} else {
							if (event.summary.awaitingInput) {
								logger.info({ loop }, "[mcp] parked on a durable prompt; run ends until answered");
								return "awaiting_input";
							}
							const roundMessages = event.summary.toolMessages ?? [];
							messagesOpenAI = [
								// Only the latest look_doc pictures stay in the request: older ones cost tokens
								// every round and are one call away.
								...(roundMessages.some(isPictureMessage)
									? withoutOlderPictures(messagesOpenAI)
									: messagesOpenAI),
								assistantToolMessage,
								...roundMessages,
							];
							// Only a run with a reviewer keeps its results, for matching targets.
							if (toolReviewer) recordRound(reviewRun.calls, calls, roundMessages);
							toolMsgCount = event.summary.toolMessages?.length ?? 0;
							toolRunCount = event.summary.toolRuns?.length ?? 0;
							logger.info(
								{ toolMsgCount, toolRunCount },
								"[mcp] tools executed; continuing loop for follow-up completion"
							);
						}

						// Check abort during tool execution
						if (checkAborted()) {
							logger.info({ loop, toolMsgCount }, "[mcp] aborting during tool execution");
							return "aborted";
						}
					}
				} finally {
					if (stopWatch) clearInterval(stopWatch);
				}
				if (turnStats.subAgentCallCount !== subAgentCallsSeen) {
					yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };
				}

				roundsWithTools += 1;

				// Check abort after all tools complete before continuing loop
				if (checkAborted()) {
					logger.info({ loop }, "[mcp] aborting after tool execution");
					return "aborted";
				}
				// Continue loop: next iteration will use tool messages to get the final content
				continue;
			}

			// No tool calls: finalize and return
			// If a think block is still open, close it for the final output
			lastAssistantContent += reasoningMerger.close();
			// A response cut by the output limit is not an answer. With a reasoning
			// model it usually ends inside the think block, so finalizing it
			// reports a half-thought as a finished turn. The same failure arrives
			// without the "length" signal when the stream dies mid-think, so a
			// think-only response counts as cut regardless of finish_reason. Retry
			// once, telling the model to answer with its remaining budget; a second
			// cut finalizes as interrupted rather than pretending completion.
			const visibleContent = visibleOf(lastAssistantContent);
			// Tools ran and the model then wrote nothing a person can read (its answer,
			// if any, is in its reasoning): asking the same model again with the same
			// tools is how this turn got here. One call with the tools taken away.
			if (roundsWithTools > 0 && visibleContent.length === 0 && !discardedTruncatedToolCalls) {
				return yield* endWithAnswerWithoutTools(
					"empty_final_round",
					loop + 1,
					lastAssistantContent
				);
			}
			const thinkOnlyAnswer = visibleContent.length === 0 && lastAssistantContent.trim().length > 0;
			const cutMidAnswer =
				(finishReason === "length" || thinkOnlyAnswer) && !discardedTruncatedToolCalls;
			if (cutMidAnswer && cutAnswerRetries < MAX_CUT_ANSWER_RETRIES) {
				cutAnswerRetries += 1;
				logger.warn(
					{ loop, attempt: cutAnswerRetries, finishReason, thinkOnlyAnswer },
					"[mcp] response ended before a visible answer; retrying"
				);
				messagesOpenAI = [
					...messagesOpenAI,
					{
						role: "assistant" as const,
						content: visibleContent || "(Response ended mid-reasoning, before a visible answer.)",
					},
					{
						role: "user" as const,
						content:
							finishReason === "length"
								? "[SYSTEM: Your previous response hit the output limit before it finished — most of it was internal reasoning. Give your final answer now, with minimal further reasoning and the answer itself kept concise.]"
								: "[SYSTEM: Your previous response ended while still inside internal reasoning, so no visible answer was produced. Give your final answer now, with minimal further reasoning and the answer itself kept concise.]",
					},
				];
				continue;
			}
			// A tool call written into the reply as markup called nothing: the
			// round ended with no tool_calls, so whatever the text promises never
			// happened, and the user would get broken markup instead of a working
			// control. Retry once with the correction; the retried round's
			// FinalAnswer replaces the leaked text client-side.
			// A whole opening tag, not a prefix: content like <hf_jobs_output> is
			// ordinary text, not a leaked call to hf_jobs.
			const leakedToolName = advertisedToolNames.find((name) =>
				new RegExp(`<${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s/>]`).test(visibleContent)
			);
			// The name is not always there to find. GLM-class templates write it as
			// plain text after `<tool_call>`, so a provider that half-parses the
			// block strips the name along with the opening tag and leaks the tail —
			// `args</arg_key><arg_value>{…}</arg_value></tool_call>`, which names
			// nothing this loop advertises. The closing markers are what survive, so
			// they are what this matches; an opening tag alone stays ordinary text,
			// which keeps prose that merely mentions the syntax out of it.
			const leakedMarkup = !leakedToolName && LEAKED_CALL_MARKUP.test(visibleContent);
			if (
				(leakedToolName || leakedMarkup) &&
				leakedToolCallRetries < MAX_LEAKED_TOOL_CALL_RETRIES
			) {
				leakedToolCallRetries += 1;
				logger.warn(
					{ loop, tool: leakedToolName ?? "(unnamed)", attempt: leakedToolCallRetries },
					"[mcp] final answer contains tool-call markup; retrying"
				);
				messagesOpenAI = [
					...messagesOpenAI,
					{ role: "assistant" as const, content: lastAssistantContent },
					{
						role: "user" as const,
						content: `[SYSTEM: Your previous response wrote a tool call as text markup (${leakedToolName ? `<${leakedToolName}> tags` : "tool-call tags such as <arg_value> and </tool_call>"}). That text called nothing — no tool ran, and the user saw broken markup instead of a working control. Respond again: make the call through the function-calling mechanism as a real tool call, and keep tool markup out of your reply text.]`,
					},
				];
				continue;
			}
			// Without this the turn finalizes empty and the route reports a bare
			// "No output was generated" instead of what actually happened.
			if (discardedTruncatedToolCalls && lastAssistantContent.trim().length === 0) {
				lastAssistantContent =
					"I couldn't complete that tool call — the request kept exceeding the output limit. Try breaking it into smaller steps.";
			}
			if (!streamedContent && lastAssistantContent.trim().length > 0) {
				yield { type: MessageUpdateType.Stream, token: lastAssistantContent };
			}
			yield {
				type: MessageUpdateType.FinalAnswer,
				text: lastAssistantContent,
				interrupted: cutMidAnswer,
			};
			logger.info(
				{ length: lastAssistantContent.length, loop },
				"[mcp] final answer emitted (no tool_calls)"
			);
			return "completed";
		}
		// The budget ran out. Not "not_applicable": that re-runs the turn with no
		// tools and discards every tool result this turn produced.
		logger.warn(
			{
				limit: hitLimit,
				rounds: roundsWithTools,
				elapsedMs: Date.now() - turnStartedAt,
				tokens: turnStats.mainTokens,
			},
			"[mcp] turn budget exhausted"
		);
		return yield* endWithAnswerWithoutTools(
			"budget_exhausted",
			roundsWithTools,
			lastAssistantContent,
			hitLimit ?? "rounds"
		);
	} catch (err) {
		const msg = String(err ?? "");
		const isAbort =
			(abortSignal && abortSignal.aborted) ||
			msg.includes("AbortError") ||
			msg.includes("APIUserAbortError") ||
			msg.includes("Request was aborted");
		if (isAbort) {
			// Expected on user stop; keep logs quiet and do not treat as error
			logger.debug({}, "[mcp] aborted by user");
			return "aborted";
		}
		// Swallowing this into "not_applicable" would tell the caller MCP never ran, and
		// it would answer the question again with no tools — discarding the tool work
		// already streamed to the user. Only a failure before anything was shown is
		// recoverable that way.
		// A silent model is not "MCP did not apply": the no-tools fallback would wait on the same
		// silent model again, so say what happened. (Before this, a round that only wrote tool-call
		// arguments counted as no output and its idle timeout vanished into the fallback.)
		if (producedOutput || err instanceof StreamIdleError) throw err;
		logger.warn({ err: msg }, "[mcp] flow failed before any output; falling back");
	}
	// Note: pooled MCP clients are shared across concurrent requests, so they must NOT be
	// closed here — that rejects other turns' in-flight tool calls with "-32000 Connection
	// closed". Idle clients are reclaimed by the pool's sweeper instead (see clientPool.ts).

	return "not_applicable";
}
