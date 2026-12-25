/**
 * The chat turn's policy for the agent loop (ADR 0164): the streamed request and its shaping, the
 * turn's limits and the answer without tools, its repairs, how a round's calls run (approvals,
 * guards, the card that parks) and how the turn ends. What a turn is set up with (connectors,
 * builtins, prompt, history) is `runMcpFlow`'s.
 */
import type { OpenAI } from "openai";
import type {
	ChatCompletionCreateParamsStreaming,
	ChatCompletionMessageFunctionToolCall,
	ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type { ObjectId } from "mongodb";
import { thinkBlockCapturePattern } from "#lib/utils/thinkTags.ts";
import { m } from "#lib/paraglide/messages.js";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";
import type { McpServerConfig } from "#lib/server/mcp/httpClient.ts";
import type { McpToolMapping, OpenAiTool } from "#lib/server/mcp/tools.ts";
import type { BrowserLeaseScope } from "#lib/server/browser/playwrightLease.ts";
import type { SubAgentTime } from "#lib/server/generation/subAgentTime.ts";
import { freshTokenFrom, type FreshToken, type RefreshAuth } from "../utils/freshAuth";
import type { ToolReviewer } from "#lib/types/ChatToolReview.ts";
import { recordRound } from "#lib/server/review/runHistory.ts";
import type { PriorCall } from "#lib/server/review/context.ts";
import { codeModeAvailable } from "#lib/server/codeExecution/codeMode.ts";
import { runsPython } from "#lib/server/codeExecution/abilities.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { logger } from "#lib/server/logger.ts";
import { reserveForReply } from "#lib/server/generation/waitingMessages.ts";
import { turnGrant } from "#lib/server/runTools/grant.ts";
import { createLoopTools } from "#lib/server/runTools/loopTools.ts";
import { redactionFromError, type TurnStatsCollector } from "#lib/server/turnStats.ts";
import { remainingImageBudget, type makeImageProcessor } from "#lib/server/endpoints/images.ts";
import type { SdkEffort } from "#lib/server/reasoningEffort.ts";
import { endOnUserTurn } from "../utils/endOnUserTurn";
import { stripLoneSurrogates } from "#lib/utils/cutText.ts";
import { withUpstreamRetry } from "../utils/upstreamRetry";
import { linkedRequestSignal, StreamIdleError } from "../utils/idleTimeout";
import type { ArtifactsMode } from "../artifacts";
import type { BuiltinTool } from "../builtinTools/types";
import { notOfferedNotes } from "../builtinTools/notOffered";
import { AGENT_SESSION_TOOL_NAMES } from "../builtinTools/agentSessionTools";
import { makeTruncator } from "../builtinTools/nestedAgent";
import { TRUNCATED_MARK } from "#lib/server/subAgentTranscripts/notes.ts";
import { EXECUTE_CODE_TOOL_NAME } from "../builtinTools/executeCodeTool";
import type { TurnConnectorRuntime } from "../mcp/connectorRuntime";
import type {
	ExecuteToolCallsParams,
	NormalizedToolCall,
	ToolExecutionEvent,
} from "../mcp/toolInvocation";
import type { ToolCallGuard } from "../mcp/toolGuard";
import type { createToolBlocker } from "../mcp/toolBlocker";
import { functionToolCalls, parseToolArguments, withParseableArguments } from "../mcp/toolArgs";
import { toPrimitive } from "../mcp/toolParams";
import {
	hasPictureMessage,
	isPictureMessage,
	isRejectedRequest,
	withoutOlderPictures,
	withoutPictures,
	type PictureState,
} from "../mcp/pictureMessages";
import {
	MAX_RECOVERED_EXECUTE_CODE_CALLS,
	recoverLeakedExecuteCodeCall,
} from "../mcp/leakedExecuteCode";
import {
	answerAllowance,
	commonCap,
	contextThresholds,
	DENSE_CHARS_PER_TOKEN,
	denseExtraTokens,
	estimateTokens,
	loweredTokenLimits,
	mayBeTooLarge,
	toolDefinitionTokens,
	MAX_TOOL_ROUNDS,
	MAX_TURN_MS,
	MAX_TURN_TOKENS,
	turnWork,
	turnLimitInstruction,
	type TurnLimit,
} from "./budgets";
import {
	cutAnswerRepair,
	cutShort,
	discardedTruncatedCalls,
	emptyFinalRoundRepair,
	leakedExecuteCodeRepair,
	leakedMarkupRepair,
	truncatedCallRepair,
	visibleOf,
} from "./repairs";
import { readAnswerStream, readRoundStream, type CallTimer } from "./streamingCall";
import type { ModelReader, ModelReply } from "./modelCall";
import type { AgentLoopPolicy, Ending, ExecuteCalls, RunState, Settled } from "./types";

export type McpFlowResult =
	| "completed"
	| "not_applicable"
	| "aborted"
	| "exhausted"
	/** A 2026-era prompt is open; the run ends here and resumes when it is answered. */
	| "awaiting_input";

// When a turn would otherwise end without an answer — the tool-round budget
// ran out, or the model put its answer only in its reasoning after tools ran
// — one last call goes out with the tools taken away, asking for the answer
// itself. Every tool result already produced stays in the conversation.
const ANSWER_NOW_INSTRUCTION =
	"[SYSTEM: The tool phase of this turn is over. Answer the person now with what you have; say plainly what you couldn't find or do.]";

/** What the turn keeps about one round of calls. */
export interface TurnRound {
	calls: NormalizedToolCall[];
	/** The round's text and reasoning, as they are persisted on its first Call update. */
	content: string;
	reasoning: string;
	unknownToolNotes: Record<string, string>;
}

export type TurnPolicy = AgentLoopPolicy<MessageUpdate, McpFlowResult, TurnRound>;

/** The request every round of the turn starts from. */
export type TurnCompletionBase = Omit<
	ChatCompletionCreateParamsStreaming,
	"messages" | "reasoning_effort"
> & {
	reasoning_effort?: SdkEffort;
};

export interface TurnPolicyInput {
	/** What the client that asked can run; absent means unknown (`runsPython`). */
	clientAbilities?: readonly string[];
	openai: OpenAI;
	completionBase: TurnCompletionBase;
	/** The system prompt and history. */
	messages: ChatCompletionMessageParam[];
	/** The model's id, for logs. */
	modelId: string;
	mayEchoReasoning: boolean;
	/** The model's context window in tokens, when it is known: without it, no context limit. */
	contextLength: number | undefined;
	/** The reply allowance each request asks for. */
	maxTokens: number | undefined;
	artifactsMode: ArtifactsMode;
	/** What is sent of the thread (old browser snapshots dropped). */
	forModel(messages: ChatCompletionMessageParam[]): ChatCompletionMessageParam[];
	conversationId: ObjectId;
	generationId: string | undefined;
	messageId: string | undefined;
	locals: App.Locals | undefined;
	abortSignal: AbortSignal | undefined;
	/** Whether Stop was pressed; also cancels what is in flight. */
	checkAborted(): boolean;
	turnStats: TurnStatsCollector;
	/** The upstream's `x-inference-provider`, once a response carried one. */
	providerHeader(): string | undefined;
	/** The person has been shown something of this turn. */
	onOutput(): void;
	pictureState: PictureState;

	// Tools. The lists and maps are live: connectors loaded mid-turn append to them.
	oaTools: OpenAiTool[];
	advertisedToolNames(): string[];
	builtinTools: BuiltinTool[];
	mapping: Record<string, McpToolMapping>;
	servers: McpServerConfig[];
	connectorRuntime: TurnConnectorRuntime | undefined;
	/** Why the agent-session tools are not offered, when they are not. */
	agentToolsWhy: string;
	nestedAgentNames: ReadonlySet<string>;
	guard: ToolCallGuard;
	toolBlocker: ReturnType<typeof createToolBlocker>;
	resolveFileRef: ExecuteToolCallsParams["resolveFileRef"];
	imageProcessor: ReturnType<typeof makeImageProcessor>;
	historyProcessor: ReturnType<typeof makeImageProcessor>;
	imageTotalBytes: number;
	/** What the history's pictures came to, filled while the history was prepared. */
	imageStats: { bytes: number };
	browserLeases: BrowserLeaseScope;
	/** The turn's sub-agents' working time, left out of the tool phase's time limit. */
	subAgentTime?: SubAgentTime;
	/** A valid token for the turn's calls once a sub-agent has worked (`utils/freshAuth.ts`). */
	refreshAuth?: RefreshAuth;

	// Approvals.
	gatePolicy: "always-allow" | "manual";
	approvedTools: Set<string>;
	toolReviewer: ToolReviewer | undefined;
	/** What the reviewer is told of this run; filled as the loop goes. */
	reviewRun: { calls: PriorCall[]; explanation: string };
	allowedFetchUrls: Set<string>;
	listedPictures?: Set<string>;
	askBeforeImages: boolean;
	/** Nobody sent this turn (a resumed scheduled or woken one): see `toolApproval.startedByNobody`. */
	startedByNobody?: boolean;

	// A message the user sent meanwhile (ADR 0172).
	/** Whose run it is, for the limits a send of the waiting message would meet. */
	ip?: string;
	/** This run carries on a reply that parked. */
	resumed?: boolean;
	/** Called when the reply ends for a waiting message. */
	onMadeWay?(): void;
}

/**
 * Think content moved out of a round's text: preserved-thinking models (e.g. Kimi K2/K3) condition
 * their next tool round on prior reasoning and degrade when it's dropped; other providers ignore
 * the field.
 */
function splitThink(text: string): { content: string; reasoning: string } {
	const thinkParts: string[] = [];
	const content = text.replace(thinkBlockCapturePattern("g"), (_match, inner: string) => {
		thinkParts.push(inner);
		return "";
	});
	// The joined value itself must stay byte-exact once it's echoed back and persisted:
	// vendors documenting preserved thinking (e.g. Z.ai's "must return the complete,
	// unmodified reasoning_content") can condition on or cache against the exact bytes, so
	// stripping whitespace here would send a corrupted trace on the next round/turn.
	return { content, reasoning: thinkParts.join("\n") };
}

/** A tool message without half characters, which some providers refuse; see cutText.ts. */
function withWholeCharacters(message: ChatCompletionMessageParam): ChatCompletionMessageParam {
	if (message.role !== "tool") return message;
	if (typeof message.content === "string") {
		const content = stripLoneSurrogates(message.content);
		return content === message.content ? message : { ...message, content };
	}
	const parts = message.content.map((part) => {
		const text = stripLoneSurrogates(part.text);
		return text === part.text ? part : { ...part, text };
	});
	return parts.every((part, i) => part === message.content[i])
		? message
		: { ...message, content: parts };
}

/** The least a shortened tool result keeps, head and tail together. */
const SHORTENED_MIN_CHARS = 200;

/** The texts of the newest round's tool results, and where each sits. */
function newestResultTexts(messages: ChatCompletionMessageParam[]) {
	const round = messages.findLastIndex(
		(message) => message.role === "assistant" && Boolean(message.tool_calls?.length)
	);
	return messages.flatMap((message, index) => {
		if (index <= round || message.role !== "tool") return [];
		if (typeof message.content === "string") return [{ index, part: -1, text: message.content }];
		return message.content.flatMap((content, part) =>
			content.type === "text" ? [{ index, part, text: content.text }] : []
		);
	});
}

/** The request with each of these texts cut to about `cap` characters, head and tail kept. */
function cutTexts(
	messages: ChatCompletionMessageParam[],
	texts: ReturnType<typeof newestResultTexts>,
	cap: number
) {
	const out = messages.slice();
	const head = Math.ceil(cap * 0.7);
	const truncate = makeTruncator(cap, head, cap - head);
	let characters = 0;
	for (const { index, part, text } of texts) {
		// A text barely over the cap would grow with the cut mark.
		const cut = text.length > cap + TRUNCATED_MARK.length ? truncate(text) : text;
		characters += cut.length;
		if (cut === text) continue;
		const message = out[index] as Extract<ChatCompletionMessageParam, { role: "tool" }>;
		out[index] = {
			...message,
			content:
				typeof message.content === "string"
					? cut
					: message.content.map((p, i) => (i === part ? { ...p, text: cut } : p)),
		};
	}
	return { messages: out, characters };
}

export function buildTurnPolicy(input: TurnPolicyInput): TurnPolicy {
	const {
		openai,
		completionBase,
		turnStats,
		pictureState,
		forModel,
		abortSignal,
		checkAborted,
		locals,
		conversationId,
		builtinTools,
		toolReviewer,
		reviewRun,
	} = input;
	// Nobody to ask: a call that needs approval is refused, as a sub-agent's is.
	// (A woken chat parks on a card instead: its person is told by push.)
	const unattended = Boolean(locals?.scheduledRun && !locals.scheduledRun.parkApprovals);
	const tools = createLoopTools({
		grant: turnGrant({
			userId: locals?.user?._id?.toString(),
			conversationId: conversationId.toString(),
			sessionId: locals?.sessionId,
			unattended,
		}),
	});
	const think = { open: false };
	// The last round's text and whether any of it was streamed: what an answer without tools
	// falls back on.
	let lastAssistantContent = "";
	let streamedContent = false;
	let stoppedWhileReading = false;
	let turnStartedAt = 0;
	let excludedAtStart = 0;
	// The last round's request as it was sent: our estimate of it, tool definitions included, and the
	// input tokens the provider counted for it.
	let last: { estimate: number; inputTokens: number | undefined } | undefined;
	let contextStop = false;
	// The context stop came from a refused request, so our estimate may be low.
	let contextRefused = false;
	// The token limits of the answer to a full context, lowered to what its request leaves.
	let answerLimits: Record<string, number> = {};
	// The request under way: its timer and its own signal, kept across its retries.
	let pending: { call: CallTimer; req: ReturnType<typeof linkedRequestSignal> } | undefined;
	// The messages as sent, built once per thread.
	let built: { from: ChatCompletionMessageParam[]; sent: ChatCompletionMessageParam[] } | undefined;

	// A round's reply is read by both `calls.open` and `assistantMessage`: split it once.
	const splits = new WeakMap<ModelReply, ReturnType<typeof splitThink>>();
	const splitReply = (reply: ModelReply) => {
		const split = splits.get(reply) ?? splitThink(reply.content ?? "");
		splits.set(reply, split);
		return split;
	};

	const turnTime = () =>
		Date.now() - turnStartedAt - ((input.subAgentTime?.excludedMs() ?? 0) - excludedAtStart);

	const requestHeaders = async () => {
		const headers: Record<string, string> = {
			"ChatUI-Conversation-ID": conversationId.toString(),
			...(appConfig.USE_USER_TOKEN && locals?.token
				? { Authorization: `Bearer ${locals.token}` }
				: {}),
		};
		// Only after a sub-agent: until then the token the turn started with is good.
		return input.subAgentTime?.used && input.refreshAuth ? input.refreshAuth(headers) : headers;
	};

	// The same for the tools and the reviewer, which hold that token too. Asked at each use: a
	// sub-agent may have started since the tools were built.
	const fresh = input.refreshAuth ? freshTokenFrom(input.refreshAuth) : undefined;
	const freshToken: FreshToken | undefined = fresh
		? async (held) => (input.subAgentTime?.used ? fresh(held) : held)
		: undefined;

	/** Send the request under way, streamed. */
	const send = async (
		from: ChatCompletionMessageParam[],
		build: () => ChatCompletionMessageParam[],
		request: (sent: ChatCompletionMessageParam[]) => ChatCompletionCreateParamsStreaming,
		signal: AbortSignal | undefined
	) => {
		pending ??= { call: turnStats.begin(), req: linkedRequestSignal(signal) };
		const { call, req } = pending;
		if (built?.from !== from) built = { from, sent: build() };
		const outgoing = request(built.sent);
		// Taken now: tools loaded later in the turn join the next request, not this one.
		const estimate = estimateTokens(built.sent) + toolDefinitionTokens(outgoing.tools);
		const stream = await openai.chat.completions.create(outgoing, {
			signal: req.signal,
			headers: await requestHeaders(),
		});
		return { stream, call, abortRequest: req.abort, estimate };
	};

	/**
	 * The size of a request about to be sent: what the provider counted for the last one, plus how
	 * much the estimate grew since. Without usage, the estimate. `definitions` are its tools'.
	 */
	const requestSize = (next: ChatCompletionMessageParam[], definitions: number) => {
		const estimate = estimateTokens(next) + definitions;
		return last?.inputTokens === undefined ? estimate : last.inputTokens + estimate - last.estimate;
	};

	/**
	 * The request of the answer to a full context: the newest results are cut down if it does not fit
	 * the window with room for the answer, and its token limits are lowered to what is left.
	 */
	const fitAnswer = (request: ChatCompletionMessageParam[], windowTokens: number) => {
		const texts = newestResultTexts(request);
		const characters = texts.reduce((sum, { text }) => sum + text.length, 0);
		// Without the tools: this call sends none.
		const size = requestSize(request, 0);
		const dense = size + denseExtraTokens(characters);
		const room = windowTokens - answerAllowance(windowTokens);
		let fitted = { messages: request, size: contextRefused ? dense : size };
		if (size > room || (contextRefused && dense > room)) {
			const rest = size - characters / 4;
			const cap = commonCap(
				texts.map(({ text }) => text.length),
				(room - rest) * DENSE_CHARS_PER_TOKEN,
				SHORTENED_MIN_CHARS,
				TRUNCATED_MARK.length
			);
			const cut = cutTexts(request, texts, cap);
			fitted = { messages: cut.messages, size: rest + cut.characters / DENSE_CHARS_PER_TOKEN };
		}
		answerLimits = loweredTokenLimits(completionBase, fitted.size, windowTokens);
		return fitted.messages;
	};

	// Every round, whatever built its messages: a request ending on an assistant
	// message is a prefill, which recent Anthropic models reject with a 400.
	const roundRequest = (messages: ChatCompletionMessageParam[]) => () =>
		forModel(endOnUserTurn(messages, "tool-loop"));

	const openRound = async (
		messages: ChatCompletionMessageParam[],
		signal: AbortSignal | undefined,
		state: RunState
	): Promise<ModelReader<MessageUpdate>> => {
		const sent = await send(
			messages,
			roundRequest(messages),
			(outgoing) => ({
				...completionBase,
				messages: outgoing,
				stream_options: { include_usage: true },
			}),
			signal
		);
		return async function* () {
			pending = undefined;
			// If provider header was exposed, notify UI so it can render "via {provider}".
			const provider = input.providerHeader();
			if (provider) {
				yield { type: MessageUpdateType.RouterMetadata, route: "", model: "", provider };
				logger.debug({ provider }, "[mcp] provider metadata emitted");
			}
			lastAssistantContent = "";
			streamedContent = false;
			const read = yield* readRoundStream({
				...sent,
				turnStats,
				stopped: checkAborted,
				onOutput: input.onOutput,
				toolsOffered: (completionBase.tools?.length ?? 0) > 0,
				artifactsMode: input.artifactsMode,
				think,
				loop: state.round,
			});
			if (read.aborted) {
				stoppedWhileReading = true;
				return { toolCalls: [] };
			}
			lastAssistantContent = read.content;
			streamedContent = read.streamedContent;
			// This request's own usage, not the turn's sum.
			last = { estimate: sent.estimate, inputTokens: sent.call.report.inputTokens };
			return {
				content: read.content,
				finishReason: read.finishReason,
				fragments: read.fragments,
				toolCalls: read.fragments.map((fragment) => ({
					id: fragment.id ?? "",
					type: "function" as const,
					function: { name: fragment.name ?? "", arguments: fragment.arguments },
				})),
			};
		};
	};

	/** The call without tools. The thread ends with its instruction. */
	const openLast = async (
		messages: ChatCompletionMessageParam[],
		signal: AbortSignal | undefined
	): Promise<ModelReader<MessageUpdate>> => {
		turnStats.stopTrackingContext();
		const sent = await send(
			messages,
			() => {
				const thread = messages.slice(0, -1);
				// Pictures from look_doc ride along unless the endpoint already refused them this turn.
				const request = [
					...forModel(pictureState.unavailable ? withoutPictures(thread) : thread),
					...messages.slice(-1),
				];
				const { contextLength } = input;
				return contextStop && contextLength ? fitAnswer(request, contextLength) : request;
			},
			(outgoing) => ({
				...completionBase,
				...answerLimits,
				tools: undefined,
				tool_choice: undefined,
				messages: outgoing,
				stream_options: { include_usage: true },
			}),
			signal
		);
		return async function* () {
			pending = undefined;
			const text = yield* readAnswerStream({
				...sent,
				turnStats,
				stopped: checkAborted,
				onOutput: input.onOutput,
			});
			return { content: text, toolCalls: [] };
		};
	};

	/**
	 * The turn's last resort, run when it would otherwise end without an answer: the call's text is
	 * the answer when a person could read any of it, else what the last round wrote, if that was
	 * readable, or the canned message.
	 */
	const answerWithoutTools = (
		reason: "budget_exhausted" | "empty_final_round",
		instruction: string,
		rounds: (state: RunState) => number,
		limit?: TurnLimit
	): Ending<MessageUpdate, McpFlowResult> => {
		let roundCount = 0;
		return {
			instruction,
			announce: (state) => {
				roundCount = rounds(state);
				if (limit) {
					// The budget ran out. Not "not_applicable": that re-runs the turn with no
					// tools and discards every tool result this turn produced.
					logger.warn(
						{
							limit,
							rounds: roundCount,
							elapsedMs: Date.now() - turnStartedAt,
							work: turnWork(turnStats.mainReports),
						},
						"[mcp] turn budget exhausted"
					);
				}
				logger.warn({ reason, rounds: roundCount, limit }, "[mcp] answering without tools");
				if (limit) turnStats.markLimit(limit);
				if (limit === "context") contextStop = true;
			},
			usable: (text) => visibleOf(text).length > 0,
			async *answered(text) {
				if (checkAborted()) return "aborted";
				yield { type: MessageUpdateType.FinalAnswer, text, interrupted: false };
				logger.info(
					{ reason, rounds: roundCount, length: text.length },
					"[mcp] final answer emitted (no tools)"
				);
				return "completed";
			},
			async *unanswered(failure) {
				if (failure) {
					// A silent model is said to be one, not papered over with the fallback.
					if (failure.error instanceof StreamIdleError) throw failure.error;
					logger.warn({ err: String(failure.error) }, "[mcp] the no-tools answer request failed");
				}
				if (checkAborted()) return "aborted";
				// A full window that even this call does not fit is an error, not an answer.
				if (failure && limit === "context") throw failure.error;
				// The failed request sent no stats: the saved ones must not keep the context size of the
				// round before it, which the tool results after it made too small.
				if (failure) yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };
				const lastRoundReadable = visibleOf(lastAssistantContent).length > 0;
				const fallback = lastRoundReadable ? lastAssistantContent : m["chat.no_answer"]();
				if (!lastRoundReadable || !streamedContent) {
					yield { type: MessageUpdateType.Stream, token: fallback };
				}
				yield { type: MessageUpdateType.FinalAnswer, text: fallback, interrupted: false };
				logger.warn(
					{ reason, rounds: roundCount },
					"[mcp] final answer is the fallback (no-tools call empty)"
				);
				return reason === "budget_exhausted" ? "exhausted" : "completed";
			},
		};
	};

	const limitEnding = (limit: TurnLimit) =>
		answerWithoutTools(
			"budget_exhausted",
			turnLimitInstruction(limit),
			(state) => state.roundsWithCalls,
			limit
		);

	/** Run a round's calls, streaming their updates; a parked call or Stop ends the turn. */
	const settle = async function* ({
		kept,
		thread,
		state,
		execute,
	}: {
		kept: TurnRound;
		thread: ChatCompletionMessageParam[];
		state: RunState;
		execute: ExecuteCalls<MessageUpdate, McpFlowResult>;
	}): AsyncGenerator<MessageUpdate, Settled<McpFlowResult>> {
		const { calls } = kept;
		let toolMsgCount = 0;
		let subAgentCallsSeen = turnStats.subAgentCallCount;
		const params: ExecuteToolCallsParams = {
			calls,
			unknownToolNotes: kept.unknownToolNotes,
			mapping: input.mapping,
			servers: input.servers,
			parseArgs: parseToolArguments,
			resolveFileRef: input.resolveFileRef,
			toPrimitive,
			processToolOutput: (text) => ({ annotated: text, sources: [] }),
			abortSignal,
			// Persisted on the round's first Call update so history replay
			// can re-attach this round's reasoning and preamble text to its
			// own message instead of moving them onto the final answer.
			roundReasoning: kept.reasoning,
			roundContent: kept.content,
			elicitation: {
				conversationId,
				generationId: input.generationId,
				messageId: input.messageId,
			},
			// A parked call resumes with no request behind it, so the identity it
			// should act as has to be recorded now, while there still is one.
			owner: {
				userId: locals?.user?._id,
				sessionId: locals?.sessionId,
			},
			browserLeases: input.browserLeases,
			...(locals?.token ? { gatewayToken: locals.token } : {}),
			...(freshToken ? { freshToken } : {}),
			builtinTools,
			// Code mode (ADR 0141): a code run may call this turn's tools, the set the model was sent.
			...(codeModeAvailable(input.clientAbilities) ? { toolDefinitions: input.oaTools } : {}),
			guard: input.guard,
			toolBlocker: input.toolBlocker,
			// Pictures a tool returns are fitted to the same image limits as the user's attachments.
			imageProcessor: input.imageProcessor,
			imageBudget: {
				bytes: remainingImageBudget(input.imageTotalBytes, input.imageStats.bytes),
				historyProcessor: input.historyProcessor,
			},
			// The pre-call checkpoint (ADR 0075): every MCP call is gated the
			// same way `web_fetch` already is, under the policy the turn resolved.
			toolApproval: {
				policy: input.gatePolicy,
				approvedTools: input.approvedTools,
				...(toolReviewer ? { reviewer: toolReviewer } : {}),
				webFetchAllowedUrls: input.allowedFetchUrls,
				...(input.listedPictures ? { webFetchListedPictures: input.listedPictures } : {}),
				...(input.askBeforeImages ? { askBeforeImages: true } : {}),
				...(input.startedByNobody ? { startedByNobody: true } : {}),
				...(unattended ? { unattended: true } : {}),
			},
		};
		// Stop is noticed by polling the abort record, and the loop only polls
		// as events arrive. A sub-agent can sit in one model call for a long
		// time, so while one runs the poll also runs on a timer, which is
		// what lets Stop reach every sub-agent through the shared signal.
		const stopWatch = calls.some((call) => input.nestedAgentNames.has(call.name))
			? setInterval(() => {
					checkAborted();
				}, 500)
			: undefined;
		let summary: Extract<ToolExecutionEvent, { type: "complete" }>["summary"] | undefined;
		try {
			const out = yield* execute(params, function* (event) {
				// Sub-agent usage lands while a tool runs (a browse task can run for
				// minutes): send the cumulative stats as it grows, not only after the round.
				if (turnStats.subAgentCallCount !== subAgentCallsSeen) {
					subAgentCallsSeen = turnStats.subAgentCallCount;
					yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };
				}
				if (event.type === "update") {
					input.onOutput();
					yield event.update;
				} else {
					if (event.summary.awaitingInput) {
						logger.info(
							{ loop: state.round },
							"[mcp] parked on a durable prompt; run ends until answered"
						);
						return { ended: "awaiting_input" };
					}
					toolMsgCount = event.summary.toolMessages?.length ?? 0;
					const toolRunCount = event.summary.toolRuns?.length ?? 0;
					logger.info(
						{ toolMsgCount, toolRunCount },
						"[mcp] tools executed; continuing loop for follow-up completion"
					);
				}

				// Check abort during tool execution
				if (checkAborted()) {
					logger.info({ loop: state.round, toolMsgCount }, "[mcp] aborting during tool execution");
					return { ended: "aborted" };
				}
				return undefined;
			});
			if (out.ended) return out.ended;
			summary = out.summary;
		} finally {
			if (stopWatch) clearInterval(stopWatch);
		}
		if (turnStats.subAgentCallCount !== subAgentCallsSeen) {
			yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };
		}

		// Check abort after all tools complete before continuing loop
		if (checkAborted()) {
			logger.info({ loop: state.round }, "[mcp] aborting after tool execution");
			return { ended: "aborted" };
		}
		const messages = (summary?.toolMessages ?? []).map(withWholeCharacters);
		return {
			messages,
			// Only the latest look_doc pictures stay in the request: older ones cost tokens
			// every round and are one call away.
			...(messages.some(isPictureMessage) ? { thread: withoutOlderPictures(thread) } : {}),
		};
	};

	/** The ending for a round's request that the provider may have refused for its size. */
	const overflowEnding = (err: unknown, state: RunState) => {
		const { contextLength, maxTokens } = input;
		// Not on the turn's first requests: there is nothing this turn added to cut or keep.
		if (!contextLength || !built || state.roundsWithCalls === 0 || !isRejectedRequest(err)) {
			return undefined;
		}
		const size = requestSize(built.sent, toolDefinitionTokens(completionBase.tools));
		if (!mayBeTooLarge(size, maxTokens, contextLength)) return undefined;
		logger.warn(
			{ model: input.modelId, size, err: String(err) },
			"[mcp] the request was refused and may be too large; answering without tools"
		);
		// The answer is a request of its own, not a retry of this one.
		pending = undefined;
		contextRefused = true;
		return limitEnding("context");
	};

	// A nearly full window. No warning before it: a long chat's history often sits near there.
	const contextLimits = (): TurnPolicy["budgets"]["limits"] => {
		if (!input.contextLength) return [];
		// The reply allowance is not kept free: a provider that refuses the sum is met when it does.
		const { maxAt } = contextThresholds(input.contextLength, undefined);
		return [
			{
				// Before the first reply there is nothing to go by.
				reached: (_state, messages) => {
					if (!last) return false;
					if (built?.from !== messages) {
						built = { from: messages, sent: roundRequest(messages)() };
					}
					return requestSize(built.sent, toolDefinitionTokens(completionBase.tools)) >= maxAt;
				},
				end: limitEnding("context"),
			},
		];
	};

	const { messageId } = input;
	let letPicturesBeSeen = false;
	// A message the user sent meanwhile waits for this reply: it ends here, successfully, and the
	// message goes under it as the next turn (`generation/waitingMessages.ts`).
	const makeWay: TurnPolicy["makeWay"] = messageId
		? {
				resumed: input.resumed,
				due: async (state, messages) => {
					// Pictures a tool just returned are not kept for later turns: the model sees them
					// first. Once a run, or a run that looks at page after page would never make way.
					const newest = messages.at(-1);
					if (newest && isPictureMessage(newest) && !letPicturesBeSeen) {
						letPicturesBeSeen = true;
						return undefined;
					}
					try {
						const run = { locals, ip: input.ip };
						if (!(await reserveForReply(conversationId, messageId, run))) return undefined;
					} catch (err) {
						logger.warn({ err: String(err) }, "[mcp] could not look for waiting messages");
						return undefined;
					}
					logger.info({ loop: state.round }, "[mcp] ending the reply for a waiting message");
					input.onMadeWay?.();
					return "completed";
				},
			}
		: undefined;

	return {
		...(makeWay ? { makeWay } : {}),
		thread: { initial: input.messages },
		started: () => {
			turnStartedAt = Date.now();
			excludedAtStart = input.subAgentTime?.excludedMs() ?? 0;
		},
		abort: {
			stopped: (state) => {
				if (!checkAborted()) return undefined;
				logger.info({ loop: state.round }, "[mcp] aborting at start of loop iteration");
				return "aborted";
			},
			afterReply: () => (stoppedWhileReading ? "aborted" : undefined),
		},
		budgets: {
			// No `rounds` cap: repair rounds count too, so the ceiling is a limit like the others,
			// checked in this order between rounds (a round in flight finishes).
			limits: [
				{ reached: (state) => state.round >= MAX_TOOL_ROUNDS, end: limitEnding("rounds") },
				// Time a sub-agent worked is not the turn's.
				{ reached: () => turnTime() >= MAX_TURN_MS, end: limitEnding("time") },
				// The main model's tokens only: helpers' are not counted here.
				{
					reached: () => turnWork(turnStats.mainReports) >= MAX_TURN_TOKENS,
					end: limitEnding("tokens"),
				},
				...contextLimits(),
			],
			nudges: [],
			roundNudges: [],
		},
		model: {
			signal: () => abortSignal,
			open: ({ messages, withTools, signal, state }) =>
				withTools ? openRound(messages, signal, state) : openLast(messages, signal),
			// A turn several productive rounds deep must not die on one throttled
			// request, or on a gateway that has no backend ready for a moment;
			// the engine absorbs what outlasts the SDK's quick retries.
			onBackoff: ({ attempt, delayMs, err, round, call }) => {
				if (call === "round") {
					logger.warn(
						{ loop: round, attempt, delayMs, err: String(err) },
						"[mcp] upstream failure; backing off in-loop"
					);
				} else {
					logger.warn(
						{ attempt, delayMs, err: String(err) },
						"[mcp] upstream failure on the no-tools answer; backing off"
					);
				}
			},
			async *failed(err, state, { call, messages }) {
				// A refused request (403) still says what the gateway did: the dot turns red.
				const refused = call === "round" ? redactionFromError(err) : undefined;
				if (refused && pending) {
					pending.call.report = { redaction: refused };
					yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };
				}
				// A model or chat template that rejects pictures in a tool turn must not end the turn:
				// retry once without them, and offer none for the rest of the turn.
				if (!isRejectedRequest(err) || !hasPictureMessage(messages)) {
					const end = call === "round" ? overflowEnding(err, state) : undefined;
					if (end) return { end };
					throw err;
				}
				const status = (err as { status?: number }).status;
				if (call === "round") {
					logger.warn(
						{ model: input.modelId, status, err: String(err) },
						"[mcp] the request with look_doc images was refused (400/413/422); retrying without them"
					);
				} else {
					logger.warn(
						{ model: input.modelId, status },
						"[mcp] the no-tools request with look_doc images was refused (400/413/422); retrying without them"
					);
				}
				pictureState.unavailable = true;
				return {
					retry: withoutPictures(messages),
					again: (second: unknown) => overflowEnding(second, state),
				};
			},
			// A streamed call missing its id: a quick non-stream request recovers full
			// tool_calls with ids.
			async *recoverCalls({ reply, calls, state, messages }) {
				const fragments = reply.fragments ?? [];
				// A call recovered from the reply's markup was never streamed.
				if (fragments.length === 0) return calls;
				if (!fragments.some((c) => c.name && !c.id)) {
					return calls.filter((c) => c.id && c.function.name);
				}
				logger.debug(
					{ loop: state.round },
					"[mcp] missing tool_call id in stream; retrying non-stream to recover ids"
				);
				// Same absorption as the streaming call: this recovery request is
				// mid-round, where a surfaced failure costs the whole turn.
				const nonStream = await withUpstreamRetry(
					async () =>
						openai.chat.completions.create(
							{
								...completionBase,
								messages: forModel(endOnUserTurn(messages, "tool-loop")),
								stream: false,
							},
							{ signal: abortSignal, headers: await requestHeaders() }
						),
					{
						signal: abortSignal,
						onBackoff: (attempt, delayMs, err) =>
							logger.warn(
								{ loop: state.round, attempt, delayMs, err: String(err) },
								"[mcp] upstream failure on id recovery; backing off in-loop"
							),
					}
				);
				turnStats.begin().absorb(nonStream);
				yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };
				return functionToolCalls(nonStream.choices?.[0]?.message?.tool_calls).map(
					(t): ChatCompletionMessageFunctionToolCall => ({
						id: t.id,
						type: "function",
						function: {
							name: t.function?.name ?? "",
							arguments: t.function?.arguments ?? "",
						},
					})
				);
			},
			assistantMessage: (reply, calls) => {
				const { content, reasoning } = splitReply(reply);
				const message: ChatCompletionMessageParam & { reasoning_content?: string } = {
					role: "assistant",
					// Never the raw calls: one unparseable payload in the history 400s
					// every later request of this turn. See withParseableArguments.
					tool_calls: withParseableArguments(calls),
					// `content` is always present — text when a preamble was streamed,
					// else null. Omitting the key entirely reads as `undefined` on
					// OpenAI-compatible backends that validate presence (llmbase 400s:
					// "messages[2].content must be a string, array, or null"), and an
					// empty string breaks the other kind that 400s on "" next to
					// tool_calls. null is the OpenAI-canonical shape for a tool-call turn
					// and satisfies both. (Trim only to TEST for emptiness.)
					content: content.trim().length > 0 ? content : null,
					// Gated by mayEchoReasoning. Still persisted regardless of the gate:
					// recording what the model thought is inert, and only sending it can
					// break a request.
					...(input.mayEchoReasoning && reasoning.trim().length > 0
						? { reasoning_content: reasoning }
						: {}),
				};
				return message;
			},
		},
		// The turn's limits read the stats, which count the main model's tokens.
		accounting: { tokens: () => 0 },
		repairs: [
			truncatedCallRepair({ label: "mcp", fileRefs: true, discardsCalls: true }),
			leakedExecuteCodeRepair({
				max: MAX_RECOVERED_EXECUTE_CODE_CALLS,
				toolOffered: () => input.advertisedToolNames().includes(EXECUTE_CODE_TOOL_NAME),
				recover: recoverLeakedExecuteCodeCall,
			}),
			emptyFinalRoundRepair((rounds) =>
				answerWithoutTools("empty_final_round", ANSWER_NOW_INSTRUCTION, () => rounds)
			),
			cutAnswerRepair(),
			leakedMarkupRepair({
				toolNames: input.advertisedToolNames,
				label: "mcp",
				effect: "no tool ran, and the user saw broken markup instead of a working control",
				discardsCalls: true,
			}),
		],
		async *finish(reply, { round }, exhausted): AsyncGenerator<MessageUpdate, McpFlowResult> {
			const discarded = discardedTruncatedCalls(exhausted);
			let text = reply.content ?? "";
			const { cut } = cutShort(reply, discarded);
			// Without this the turn finalizes empty and the route reports a bare
			// "No output was generated" instead of what actually happened.
			if (discarded && text.trim().length === 0) {
				text =
					"I couldn't complete that tool call — the request kept exceeding the output limit. Try breaking it into smaller steps.";
			}
			if (!streamedContent && text.trim().length > 0) {
				yield { type: MessageUpdateType.Stream, token: text };
			}
			yield { type: MessageUpdateType.FinalAnswer, text, interrupted: cut };
			logger.info(
				{ length: text.length, loop: round },
				"[mcp] final answer emitted (no tool_calls)"
			);
			return "completed";
		},
		calls: {
			tools,
			open: async ({ reply, calls: toolCalls }) => {
				const { content, reasoning } = splitReply(reply);
				const calls: NormalizedToolCall[] = toolCalls.map((call) => ({
					id: call.id,
					name: call.function.name,
					arguments: call.function.arguments,
				}));
				// A call to a tool of a connector that is not loaded loads it, then runs, rather than
				// failing: the assistant knows the tool name from its list.
				const autoLoads =
					(await input.connectorRuntime?.loadForCalls(calls.map((call) => call.name))) ?? [];
				// A tool name more than one unloaded connector offers is not guessed at: the call fails
				// with the choice, and the model loads the one it means.
				const unknownToolNotes = Object.fromEntries([
					// Before the builtins' notes, which say more of a name that is one of theirs.
					...autoLoads.flatMap((report) =>
						report.status === "not loaded"
							? [
									[
										report.name,
										`Unknown MCP function: ${report.name}. These connectors are not loaded yet: ${report.candidates.join(", ")}. If it is a tool of one of them, call load_tools with its name, then call the tool again.`,
									],
								]
							: []
					),
					// A known builtin this turn does not offer is unavailable, not unknown.
					...Object.entries(
						notOfferedNotes(new Set(builtinTools.map((tool) => tool.name)), {
							...(input.agentToolsWhy
								? Object.fromEntries(
										[...AGENT_SESSION_TOOL_NAMES].map((n) => [n, input.agentToolsWhy])
									)
								: {}),
							...(runsPython(input.clientAbilities)
								? {}
								: { [EXECUTE_CODE_TOOL_NAME]: "Python is not available in this reply" }),
						})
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
				reviewRun.explanation = content.trim();
				return { calls, content, reasoning, unknownToolNotes };
			},
			settle,
			// Only a run with a reviewer keeps its results, for matching targets.
			finished: (calls, messages) => {
				if (toolReviewer) recordRound(reviewRun.calls, calls, messages);
			},
		},
	};
}
