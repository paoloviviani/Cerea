/**
 * The sub-agent's policy for the agent loop (ADR 0164): the offered tools and their allowlist,
 * the approval gate and the relay, the limits and their forced summary, the repetition nudge,
 * progress and what is saved. Also the approval pieces other callers use, which `nestedAgent.ts`
 * re-exports.
 */
import { freshTokenFrom } from "../utils/freshAuth.ts";
import { endOnUserTurn } from "#lib/server/textGeneration/utils/endOnUserTurn.ts";
import type {
	ChatCompletionCreateParamsNonStreaming,
	ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { logger } from "#lib/server/logger.ts";
import { subAgentSessionHeader } from "#lib/server/sessionHeader.ts";
import { defaultRefusal, grantCovers, subAgentGrant } from "#lib/server/runTools/grant.ts";
import { createLoopTools } from "#lib/server/runTools/loopTools.ts";
import type { McpToolMapping, OpenAiTool } from "#lib/server/mcp/tools.ts";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { runsWithoutAsking } from "#lib/server/mcp/readOnlyTool.ts";
import { createSchemaPreflightGuard } from "#lib/server/mcp/preflightGuard.ts";
import type { BrowserLeaseScope } from "#lib/server/browser/playwrightLease.ts";
import { isPlaywrightConfig } from "#lib/server/browser/playwrightHints.ts";
import { classifyGatewayError, quotaNoticeForModel } from "#lib/server/gatewayErrors.ts";
import type { PausedNestedRun } from "#lib/types/SubAgentRun.ts";
import type { ReviewContext } from "#lib/types/ChatToolReview.ts";
import { buildReviewContext, type UserMessageInput } from "#lib/server/review/context.ts";
import { callsOfThread, delegatingPrompt } from "#lib/server/review/runHistory.ts";
import {
	APPROVAL_REFUSAL_PREFIX,
	decide,
	subAgentRefusalText,
	type RunKind,
	type ToolFacts,
} from "#lib/server/approval/decide.ts";
import { unattendedRefusalText } from "../builtinTools/unattendedRefusal";
import { recordNestedAgentCalls, type LoggedCall } from "../builtinTools/nestedAgentCallLog";
import { LOAD_TOOLS_TOOL_NAME } from "../builtinTools/loadToolsTool";
import type { BuiltinToolContext, BuiltinToolResult, PageReads } from "../builtinTools/types";
import type { NestedAgentDeps, NestedAgentSpec } from "../builtinTools/nestedAgent";
import type { NormalizedToolCall } from "../mcp/toolInvocation";
import { composeGuards, type ToolCallGuard } from "../mcp/toolGuard";
import { parseToolArguments, withParseableArguments } from "../mcp/toolArgs";
import { toPrimitive } from "../mcp/toolParams";
import { isRateLimitError } from "../utils/upstreamRetry";
import { contextFull, contextThresholds, timeLimit } from "./budgets";
import { CALL_LIMIT_PREFIX } from "#lib/server/subAgentTranscripts/notes.ts";
import { sendNonStreaming } from "./modelCall";
import {
	leakedCallIn,
	leakedMarkupRepair,
	lengthCutRepair,
	truncatedCallRepair,
	visibleOf,
} from "./repairs";
import type { AgentLoopPolicy, Ending, ExecuteCalls, RunState, Settled } from "./types";

const NESTED_CALL_TIMEOUT_MS = 120_000;
/** A call repeated this many times with identical arguments earns the nudge. */
const REPETITION_THRESHOLD = 3;
/** Two cuts and the run reports what it has rather than looping on the limit. */
const MAX_LENGTH_CUT_RETRIES = 2;

/** One round of calls: what runs now, and what waits on the person's say (ADR 0147). */
export interface SubAgentRound {
	repeatCounts: Map<string, number>;
	/** Whether a call of this round has now been made `REPETITION_THRESHOLD` times. */
	repeated: boolean;
	/** Tool messages settled so far: refusals first, then calls in the order they ran. */
	done: ChatCompletionMessageParam[];
	/** Calls the allowlist rejected: reported with the first calls that run. */
	refusedCalls: LoggedCall[];
	immediate: NormalizedToolCall[];
	/** Calls the reviewer (Auto) allowed: they run through the open gate, after `immediate`. */
	reviewed: NormalizedToolCall[];
	/** Calls that need approval, in order; asked about one at a time. */
	gated: NormalizedToolCall[];
	/** The person's answer about `gated[0]`, when the run was resumed on it. */
	decision?: boolean;
}

export type SubAgentPolicy = AgentLoopPolicy<never, BuiltinToolResult, SubAgentRound>;

/** A call a sub-agent made that needs the person's approval, as the card shows it. */
export interface SubAgentCallAsk {
	/** Grant key: `server:tool`. */
	tool: string;
	args: Record<string, unknown>;
	mcp: { server: string; toolName: string };
}

/**
 * What the reviewer is told about one call of a helper's round (ADR 0156): the user's words from the
 * parent turn, the helper's own earlier calls, the other calls of this round as "same round", and
 * the parent model's brief labelled as written by a model.
 */
export function reviewContextForCall(input: {
	call: { id: string };
	round: ReadonlyArray<{ id: string; function?: { name?: string; arguments?: string } }>;
	thread: ReadonlyArray<ChatCompletionMessageParam>;
	userMessages: UserMessageInput[] | undefined;
	explanation: string;
	args: unknown;
}): ReviewContext {
	const roundIds = new Set(input.round.map((c) => c.id));
	const earlier = callsOfThread(input.thread).filter((c) => !roundIds.has(c.id));
	const sameRound = input.round
		.filter((c) => c.id !== input.call.id)
		.map((c) => ({
			name: c.function?.name ?? "",
			args: parseToolArguments(c.function?.arguments ?? "") ?? {},
			sameRound: true,
		}));
	const brief = delegatingPrompt(input.thread);
	return buildReviewContext({
		userMessages: input.userMessages ?? [],
		priorCalls: [...earlier, ...sameRound],
		...(input.explanation.trim() ? { agentExplanation: input.explanation } : {}),
		...(brief
			? { modelPrompts: [{ writer: "the assistant that started this helper", text: brief }] }
			: {}),
		reviewedArgs: input.args,
	});
}

/**
 * Whether a sub-agent's MCP call needs the person's approval, and if so what to ask. Null when it
 * does not (the policy is always-allow, the conversation approved the tool, a connector marks it
 * read-only: ADR 0147), when it is no connector call, and for the managed browser, which keeps its
 * own gate and is never asked about on a sub-agent's behalf.
 */
export function subAgentCallAsk(
	mapping: Record<string, McpToolMapping>,
	approval: NestedAgentDeps["toolApproval"],
	servers: ReadonlyArray<{ name: string; url: string }>,
	call: { name: string; arguments: string }
): SubAgentCallAsk | null {
	const entry = mapping[call.name];
	if (!entry) return null;
	const facts = connectorFacts(entry, servers);
	// Asked about whatever the run can do with the answer (a card or a refusal): any answer but "run" needs one.
	const needs = decide(
		"subAgent",
		facts,
		{ policy: approval?.policy ?? "manual", relay: true },
		{ approved: approval?.approvedTools.has(facts.tool) ?? false }
	);
	if (needs.outcome === "run") return null;
	return {
		tool: facts.tool,
		args: parseToolArguments(call.arguments) ?? {},
		mcp: { server: entry.server, toolName: entry.tool },
	};
}

/**
 * What a sub-agent's connector call is, as the approval decision reads it: the managed browser keeps
 * its own gate and is never asked about on a sub-agent's behalf, and a connector's read-only tool
 * needs no card in the main chat, so a sub-agent may use it too (ADR 0147).
 */
function connectorFacts(
	entry: McpToolMapping,
	servers: ReadonlyArray<{ name: string; url: string }>
): ToolFacts {
	const server = servers.find((s) => s.name === entry.server);
	return {
		tool: `${entry.server}:${entry.tool}`,
		...(server && isPlaywrightConfig(server) ? { ownGate: true as const } : {}),
		...(runsWithoutAsking(entry, server) ? { readOnly: true as const } : {}),
	};
}

/**
 * The gate every MCP call of a sub-agent passes. A call the person already approved (or any call
 * under `always-allow`, or a connector's read-only tool) goes through. Any other is refused with a
 * message the model reads, unless the run was given a relay (ADR 0147): it then never reaches this
 * guard unasked, because the loop pauses on it and asks through the parent turn's card first, and
 * runs it through an always-allow copy of this guard once the person said yes. The refusal stays the
 * last line of defence, and is all a run without a relay (a background task) ever gets.
 */
export function createSubAgentApprovalGuard(
	mapping: Record<string, McpToolMapping>,
	approval: NestedAgentDeps["toolApproval"],
	servers: ReadonlyArray<{ name: string; url: string }> = []
): ToolCallGuard {
	return {
		allowParking: false,
		async before(call) {
			const entry = mapping[call.fnName];
			const facts: ToolFacts = entry ? connectorFacts(entry, servers) : { tool: call.fnName };
			// The guard cannot ask: a card is the loop's own business, through the relay, before a call reaches here.
			const kind: RunKind = approval?.unattended ? "scheduled" : "subAgent";
			const d = decide(
				kind,
				// (The managed browser's own gate runs before this guard; it is not this guard's to judge.)
				{ tool: facts.tool, ...(facts.readOnly ? { readOnly: true } : {}) },
				{ policy: approval?.policy ?? "manual" },
				{ approved: approval?.approvedTools.has(facts.tool) ?? false }
			);
			// Fail closed: only "run" goes through. A card or a review is not this guard's to answer (the loop's
			// relay asks first), so reaching here with one is a refusal, as is any outcome added later.
			if (d.outcome === "run") return { allow: true };
			return {
				allow: false,
				message: d.outcome === "refuse" ? d.message : subAgentRefusalText(facts.tool),
			};
		},
		async after() {
			return undefined;
		},
	};
}

/** JSON with object keys sorted at every depth, so arg order can't defeat the repetition check. */
const stableStringify = (value: unknown): string =>
	JSON.stringify(value, (_key, val: unknown) =>
		val && typeof val === "object" && !Array.isArray(val)
			? Object.fromEntries(
					Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
				)
			: val
	) ?? "";

export function buildSubAgentPolicy(input: {
	spec: NestedAgentSpec;
	ctx: BuiltinToolContext;
	deps: NestedAgentDeps;
	browserLeases: BrowserLeaseScope;
	/** The system message of the run. */
	systemContent: string;
}): SubAgentPolicy | { error: string } {
	const { spec, ctx, deps, browserLeases, systemContent } = input;
	// A tool that counts or remembers gets an instance of its own for this run: a sub-agent's
	// page reads are not the turn's, nor another sub-agent's. The run's page-reading tools share
	// one count. On resume it includes the reads of a tool that is not on offer now (the browser
	// may be down).
	const storedToolState = spec.resume?.paused.toolState ?? {};
	const pageReads: PageReads = {
		used: Object.values(storedToolState).reduce<number>(
			(sum, state) => sum + ((state as { uses?: number } | null)?.uses ?? 0),
			0
		),
	};
	const allowedBuiltins = deps.hostBuiltinTools
		.filter((tool) => spec.allowedTools.has(tool.name))
		.map((tool) => tool.forSubAgent?.(storedToolState[tool.name], pageReads) ?? tool);
	const builtinNames = new Set(allowedBuiltins.map((tool) => tool.name));
	// Builtins run in this process, so provenance is not a question for them.
	const serversByName = new Map(deps.servers.map((server) => [server.name, server]));
	const fromAllowedServer = (fnName: string): boolean => {
		if (!spec.requireToolServer) return true;
		const server = serversByName.get(deps.mapping[fnName]?.server ?? "");
		return server ? spec.requireToolServer(server) : false;
	};
	const nestedTools: OpenAiTool[] = [
		...allowedBuiltins.map((tool) => tool.definition),
		...deps.mcpTools.filter(
			(tool) =>
				spec.allowedTools.has(tool.function.name) &&
				!builtinNames.has(tool.function.name) &&
				fromAllowedServer(tool.function.name)
		),
	];
	if (nestedTools.length === 0) return { error: spec.failure.noTools };
	const availableNames = new Set(nestedTools.map((tool) => tool.function.name));
	const sessionHeaders = subAgentSessionHeader(ctx.conversationId, ctx.toolCallId);
	const owner = {
		userId: ctx.userId?.toString(),
		conversationId: ctx.conversationId?.toString(),
		sessionId: ctx.sessionId,
		runKind: deps.toolApproval?.unattended ? ("scheduled" as const) : ("subAgent" as const),
	};
	// What the model may call.
	const offer = subAgentGrant(owner, availableNames, spec.label);
	// What may run. A call kept from before a pause was admitted then and still runs, though this
	// run's own list may not name it (a run paused before its list kept the tools it had loaded).
	// The model is not offered it again.
	const kept = spec.resume?.paused.round.waiting.map((call) => call.name) ?? [];
	const runnable = kept.length > 0 ? new Set([...availableNames, ...kept]) : availableNames;
	const tools = createLoopTools({
		grant: runnable === availableNames ? offer : subAgentGrant(owner, runnable, spec.label),
	});
	// A sub-agent allowed `load_tools` may call what it loads, and what it loads is loaded for the
	// whole conversation. The list it was given at the start grows as the turn's does.
	// Only tools added after this agent started count: one that was on offer at the start and left
	// out of its allowlist stays out, whoever loads what afterwards.
	let seenConnectorsVersion = deps.connectors?.version ?? 0;
	const startToolCount = deps.mcpTools.length;
	const offeredAtStart = new Set(deps.mcpTools.map((tool) => tool.function.name));
	const refreshLoadedTools = () => {
		const version = deps.connectors?.version ?? 0;
		if (version === seenConnectorsVersion) return;
		seenConnectorsVersion = version;
		if (!builtinNames.has(LOAD_TOOLS_TOOL_NAME)) return;
		const current = new Map(deps.servers.map((server) => [server.name, server]));
		for (const tool of deps.mcpTools.slice(startToolCount)) {
			const name = tool.function.name;
			if (availableNames.has(name) || builtinNames.has(name) || offeredAtStart.has(name)) continue;
			const server = current.get(deps.mapping[name]?.server ?? "");
			if (spec.requireToolServer && !(server && spec.requireToolServer(server))) continue;
			nestedTools.push(tool);
			availableNames.add(name);
			runnable.add(name);
		}
	};
	spec.onToolList?.(() => {
		// What a call of the round in flight loaded counts too.
		refreshLoadedTools();
		return [...new Set([...spec.allowedTools, ...availableNames])];
	});
	// Preflight first: it books nothing, which is the ordering composeGuards requires.
	// The approval gate follows it, and is always there: a sub-agent never runs
	// an MCP tool the person would have been asked about in the main chat.
	const approvalGuard = createSubAgentApprovalGuard(deps.mapping, deps.toolApproval, deps.servers);
	const preflightGuard = [
		createSchemaPreflightGuard(deps.mapping),
		approvalGuard,
		...(spec.guard ? [spec.guard] : []),
	].reduce(composeGuards);
	// What a call the person said yes to runs through: the same checks, and the approval gate open.
	// Used for that one call only, never for the rest of a round.
	const approvedGuard = [
		createSchemaPreflightGuard(deps.mapping),
		createSubAgentApprovalGuard(deps.mapping, { policy: "always-allow", approvedTools: new Set() }),
		...(spec.guard ? [spec.guard] : []),
	].reduce(composeGuards);
	const relay =
		spec.relay && deps.toolApproval?.relay === true && deps.toolApproval.policy === "manual"
			? spec.relay
			: undefined;
	const callAsk = (call: NormalizedToolCall) =>
		relay && !builtinNames.has(call.name)
			? subAgentCallAsk(deps.mapping, deps.toolApproval, deps.servers, call)
			: null;
	/** The run's own tool when the chat, on Auto, would put this call to the reviewer. */
	const toolToReview = (call: NormalizedToolCall) => {
		const args = parseToolArguments(call.arguments);
		// Arguments that cannot be read never run: the executor says so.
		if (!args) return undefined;
		const tool = allowedBuiltins.find(({ name }) => name === call.name);
		return tool?.needsReview?.(args) ? tool : undefined;
	};
	const resumed = spec.resume?.paused;
	// The tools the last request offered: what a call written as text could have been meant for.
	let offeredNames: string[] = [];
	// A final reply that was asked for again (it may only have quoted a call). Until a later round
	// runs calls, a run that comes to nothing, or to something worse, returns it.
	let keptAnswer = resumed?.keptAnswer;
	// The cut retries already spent when it was kept: any later one means what follows was cut.
	let cutsWhenKept = resumed?.keptAnswerCuts ?? resumed?.lengthCutRetries ?? 0;
	const cutSinceKept = (state: RunState) => (state.repairs.get("lengthCut") ?? 0) > cutsWhenKept;
	/** What a run with a kept answer returns when it has no other: a Stop still counts. */
	const fallBack = (answer: string): BuiltinToolResult => {
		if (ctx.abortSignal?.aborted) return { error: "Aborted by user" };
		logger.warn({}, `[${spec.label}] the retry came to nothing; returning the first answer`);
		return { resultText: answer };
	};
	const callCounts = new Map<string, number>(resumed?.callCounts ?? []);
	// Every call the run has made, refused ones included; kept across a pause with the counts.
	const callsMade = () => [...callCounts.values()].reduce((sum, n) => sum + n, 0);

	// The parent's tool set and tool_choice never reach the sub-agent; stream
	// is overridden per request below.
	const base = { ...deps.completionBase };
	delete base.tools;
	delete base.tool_choice;

	const context = contextThresholds(deps.contextLengthTokens, base.max_tokens);

	// The run's own clock, started once the thread has first been saved. A user's Stop ends
	// everything at once; the deadline ends the work but still lets the run answer with what it
	// found. Time spent waiting for the person's answer is not the run's time: a resumed run gets
	// what is left.
	let startedAt = 0;
	let deadlineSignal: AbortSignal | undefined;
	let runSignal: AbortSignal | undefined;
	const startClock = () => {
		startedAt = Date.now();
		deadlineSignal = spec.deadlineMs
			? AbortSignal.timeout(Math.max(1, spec.deadlineMs - baseActiveMs))
			: undefined;
		runSignal =
			ctx.abortSignal && deadlineSignal
				? AbortSignal.any([ctx.abortSignal, deadlineSignal])
				: (ctx.abortSignal ?? deadlineSignal);
	};
	const baseActiveMs = resumed?.activeMs ?? 0;
	const activeMs = () => baseActiveMs + (Date.now() - startedAt);
	const timedOut = () => Boolean(deadlineSignal?.aborted) && !ctx.abortSignal?.aborted;
	const observer = spec.observer;

	const emitProgress = (iteration: number, message: string) => {
		if (!message.startsWith("▸")) observer?.activity?.(message);
		ctx.elicitationSink?.emit({
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Progress,
			uuid: ctx.uuid,
			// With a limit on calls, that is what the count is of; otherwise the rounds.
			progress: spec.maxCalls === undefined ? iteration : Math.min(callsMade(), spec.maxCalls),
			total: spec.maxCalls ?? spec.maxIterations,
			message,
		});
	};

	/** A limit's forced summary: the answer is whatever the model writes, else `failureText`. */
	const summary = (
		instruction: string,
		failureText: string,
		announce: (state: RunState) => void
	): Ending<never, BuiltinToolResult> => {
		let cutBefore = false;
		return {
			announce: (state) => {
				cutBefore = cutSinceKept(state);
				announce(state);
			},
			instruction,
			// With an answer kept, it is not replaced by a summary that is cut, or is nothing but
			// reasoning, or writes a call as text again.
			usable: (text, finishReason) => {
				if (keptAnswer === undefined) return text.length > 0;
				if (cutBefore || finishReason === "length") return false;
				return visibleOf(text).length > 0 && !leakedCallIn(text, offeredNames, true);
			},
			answered: (content) => ({ resultText: content }),
			unanswered: (failure) => {
				if (failure) {
					logger.warn({ err: String(failure.error) }, `[${spec.label}] forced summary call failed`);
				}
				return keptAnswer === undefined ? { error: failureText } : fallBack(keptAnswer);
			},
		};
	};
	const timeSummary = (announce: (state: RunState) => void) =>
		summary(
			spec.stop.timeLimit ?? spec.stop.iterationLimit,
			spec.failure.timeLimit ?? spec.failure.iterationLimit,
			announce
		);
	const announceTime = ({ round }: RunState) =>
		emitProgress(round, "Time limit reached — wrapping up");

	// The tools and the reviewer hold the token the turn started with: the same refresh as requests.
	const freshToken = deps.refreshAuth ? freshTokenFrom(deps.refreshAuth) : undefined;

	/** Run calls through the executor, settle their messages on the round and report each step. */
	const runCalls = async function* (
		execute: ExecuteCalls<never, BuiltinToolResult>,
		iteration: number,
		round: SubAgentRound,
		calls: NormalizedToolCall[],
		guard: ToolCallGuard,
		refused: LoggedCall[] = []
	): AsyncGenerator<never, void> {
		let toolMessages: ChatCompletionMessageParam[] = [];
		if (calls.length > 0) {
			keptAnswer = undefined;
			observer?.calling?.(
				calls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args }))
			);
			emitProgress(
				iteration + 1,
				// One per line: the UI renders each as its own row.
				calls.map((call) => `▸ ${call.name} ${call.arguments.slice(0, 80)}`).join("\n")
			);
			// The sub-agent's raw Call/Result updates stay internal (no `watch`) — the
			// whole point is that only the summary reaches the outer
			// conversation. Progress is reported on the parent call itself.
			const exec = yield* execute({
				calls,
				mapping: deps.mapping,
				servers: deps.servers,
				parseArgs: parseToolArguments,
				toPrimitive,
				processToolOutput: (text) => ({ annotated: text, sources: [] }),
				abortSignal: runSignal,
				browserLeases,
				builtinTools: allowedBuiltins,
				...(freshToken ? { freshToken } : {}),
				// Preflight and the approval gate. The budget guard stays absent by design — the
				// allowlist is what keeps a sub-agent from spending — but checking
				// a call against its own schema is not a policy, it is the round
				// trip and the iteration this run would otherwise lose.
				guard,
				// No `elicitation`: the sub-agent has no chat to ask, so an
				// input-required response comes back as an ordinary tool error.
			});
			toolMessages = exec.summary?.toolMessages ?? [];
		}

		round.done.push(
			...toolMessages.map((message) =>
				message.role === "tool" && typeof message.content === "string"
					? { ...message, content: spec.truncateOutput(message.content) }
					: message
			)
		);

		// Refusals never reach executeToolCalls, so they carry their own name,
		// arguments and count rather than being reconstructed from the message.
		if (observer?.step) {
			const resultOf = new Map<string, string>();
			for (const message of toolMessages) {
				if (message.role === "tool" && typeof message.content === "string") {
					resultOf.set(message.tool_call_id, message.content);
				}
			}
			for (const call of calls) {
				const content = resultOf.get(call.id);
				const failed = content === undefined || content.startsWith("Error: ");
				observer.step({
					id: call.id,
					name: call.name,
					arguments: call.arguments,
					outcome: !failed
						? "ok"
						: content?.slice(7).startsWith(APPROVAL_REFUSAL_PREFIX)
							? "refused"
							: "error",
					...(failed && content ? { error: content.slice(7) } : {}),
				});
			}
			for (const call of refused) {
				observer.step({
					id: call.id,
					name: call.name,
					arguments: call.arguments,
					outcome: "refused",
				});
			}
		}

		recordNestedAgentCalls(
			ctx,
			spec.label,
			iteration,
			calls.map((call) => ({
				id: call.id,
				name: call.name,
				arguments: call.arguments,
				repeatCount: round.repeatCounts.get(call.id) ?? 1,
			})),
			toolMessages,
			refused
		);
	};

	/** The person said no: the call is not run, and the model is told so it can carry on without it. */
	const declineCall = (
		iteration: number,
		round: SubAgentRound,
		call: NormalizedToolCall,
		ask: SubAgentCallAsk | null
	) => {
		const message =
			`The person declined to run ${ask?.tool ?? call.name}. Do not retry it. ` +
			"Carry on with the other tools, or say in your answer that the person did not allow this step.";
		round.done.push({ role: "tool", tool_call_id: call.id, content: `Error: ${message}` });
		observer?.step?.({
			id: call.id,
			name: call.name,
			arguments: call.arguments,
			outcome: "refused",
			error: message,
		});
		recordNestedAgentCalls(
			ctx,
			spec.label,
			iteration,
			[],
			[],
			[
				{
					id: call.id,
					name: call.name,
					arguments: call.arguments,
					repeatCount: round.repeatCounts.get(call.id) ?? 1,
				},
			]
		);
	};

	const toolState = (): Pick<PausedNestedRun, "toolState"> => {
		const kept = allowedBuiltins.flatMap((tool) =>
			tool.runState ? [[tool.name, tool.runState()] as const] : []
		);
		const state = { ...storedToolState, ...Object.fromEntries(kept) };
		return Object.keys(state).length > 0 ? { toolState: state } : {};
	};

	/**
	 * Finish a round: run what needs no approval, then each call that needs it in turn. A call that
	 * still needs the person's say pauses the run: its state is kept (`spec.relay.pause`) and the
	 * round stays unfinished until `resume` brings the answer.
	 */
	const settle = async function* (args: {
		kept: SubAgentRound;
		thread: ChatCompletionMessageParam[];
		state: RunState;
		execute: ExecuteCalls<never, BuiltinToolResult>;
	}): AsyncGenerator<never, Settled<BuiltinToolResult>> {
		const { kept: round, thread, state, execute } = args;
		const iteration = state.round;
		yield* runCalls(execute, iteration, round, round.immediate, preflightGuard, round.refusedCalls);
		if (round.reviewed.length > 0) {
			yield* runCalls(execute, iteration, round, round.reviewed, approvedGuard);
		}
		let queue = round.gated;
		let decision = round.decision;
		while (queue.length > 0) {
			if (ctx.abortSignal?.aborted) break;
			const [call, ...rest] = queue;
			if (decision !== undefined) {
				// The answer is for this call alone; the next one is asked about, or runs on a grant.
				if (decision) yield* runCalls(execute, iteration, round, [call], approvedGuard);
				else {
					const ask = subAgentCallAsk(deps.mapping, undefined, deps.servers, call);
					declineCall(iteration, round, call, ask);
				}
				decision = undefined;
				queue = rest;
				continue;
			}
			const ask = callAsk(call);
			if (!ask) {
				// Covered since it was queued (the person allowed the tool for the conversation).
				yield* runCalls(execute, iteration, round, [call], preflightGuard);
				queue = rest;
				continue;
			}
			let asked = false;
			try {
				const paused: PausedNestedRun = {
					thread: thread.slice(1),
					iteration,
					totalTokens: state.lastTokens,
					spentTokens: state.spentTokens,
					warned: state.nudged.has("contextWarn"),
					repetitionNudged: state.nudged.has("repetition"),
					lengthCutRetries: state.repairs.get("lengthCut") ?? 0,
					// Only once used, so a run that needed no repair keeps the same state as before.
					...(state.repairs.get("truncatedCall")
						? { truncatedCallRetries: state.repairs.get("truncatedCall") }
						: {}),
					...(state.repairs.get("leakedMarkup")
						? { leakedMarkupRetries: state.repairs.get("leakedMarkup") }
						: {}),
					...(keptAnswer === undefined ? {} : { keptAnswer, keptAnswerCuts: cutsWhenKept }),
					callCounts: [...callCounts],
					activeMs: activeMs(),
					...toolState(),
					round: {
						done: round.done,
						waiting: queue,
						repeatCounts: [...round.repeatCounts],
					},
				};
				asked = (await relay?.pause(paused, ask)) === true;
			} catch (err) {
				logger.warn({ err: String(err) }, `[${spec.label}] could not pause to ask the person`);
			}
			if (asked) return { ended: { awaitingInput: true } };
			// Could not ask: refused, as for a run that has no relay.
			yield* runCalls(execute, iteration, round, [call], preflightGuard);
			queue = rest;
		}
		return { messages: round.done };
	};

	return {
		thread: {
			initial: [
				{ role: "system", content: systemContent },
				...(resumed ? resumed.thread : (spec.history ?? [])),
				...(spec.task && !resumed ? [{ role: "user" as const, content: spec.task }] : []),
			],
			steering: async () => (await spec.pullMessages?.()) ?? [],
			// The thread as a surface that keeps it sees it: all but the system message.
			save: async (messages) => {
				if (!spec.onThread) return;
				try {
					await spec.onThread(messages.slice(1));
				} catch (err) {
					logger.warn({ err: String(err) }, `[${spec.label}] keeping the thread failed`);
				}
			},
		},
		...(resumed
			? {
					resume: {
						round: resumed.iteration,
						kept: {
							repeatCounts: new Map(resumed.round.repeatCounts),
							repeated: resumed.round.repeatCounts.some(([, n]) => n >= REPETITION_THRESHOLD),
							done: [...resumed.round.done],
							refusedCalls: [],
							immediate: [],
							reviewed: [],
							gated: resumed.round.waiting,
							decision: spec.resume?.allow,
						},
						lastTokens: resumed.totalTokens,
						spentTokens: resumed.spentTokens,
						nudged: [
							...(resumed.warned ? ["contextWarn"] : []),
							...(resumed.repetitionNudged ? ["repetition"] : []),
						],
						repairs: [
							["lengthCut", resumed.lengthCutRetries],
							["truncatedCall", resumed.truncatedCallRetries ?? 0],
							["leakedMarkup", resumed.leakedMarkupRetries ?? 0],
						],
					},
				}
			: {}),
		started: () => {
			startClock();
			if (!resumed) emitProgress(0, spec.progress.start);
		},
		abort: {
			stopped: () => (ctx.abortSignal?.aborted ? { error: "Aborted by user" } : undefined),
		},
		budgets: {
			rounds: {
				max: spec.maxIterations,
				end: summary(spec.stop.iterationLimit, spec.failure.iterationLimit, () => {
					logger.warn({}, `[${spec.label}] iteration limit reached; extracting summary`);
					emitProgress(spec.maxIterations, "Iteration limit reached — extracting summary");
				}),
			},
			limits: [
				timeLimit(
					timedOut,
					timeSummary((state) => {
						logger.warn(
							{ iteration: state.round },
							`[${spec.label}] time limit reached; forcing summary`
						);
						announceTime(state);
					})
				),
				{
					reached: () => spec.maxCalls !== undefined && callsMade() >= spec.maxCalls,
					end: summary(
						spec.stop.callLimit ?? spec.stop.iterationLimit,
						spec.failure.iterationLimit,
						({ round }) => {
							logger.warn(
								{ iteration: round },
								`[${spec.label}] tool call limit reached; forcing summary`
							);
							emitProgress(round, "Tool call limit reached — wrapping up");
						}
					),
				},
				contextFull(
					context.maxAt,
					summary(spec.stop.contextMax, spec.failure.contextMax, ({ lastTokens, round }) => {
						logger.warn(
							{ totalTokens: lastTokens, iteration: round },
							`[${spec.label}] context max reached; forcing summary`
						);
						emitProgress(round, "Context limit reached — wrapping up");
					})
				),
			],
			nudges: [
				{
					name: "contextWarn",
					due: (state) => state.lastTokens >= context.warnAt,
					message: spec.stop.contextWarn,
				},
			],
			roundNudges: [
				{
					name: "repetition",
					due: ({ kept }) => kept.repeated,
					message: spec.stop.repetition,
					log: ({ state }) =>
						logger.warn({ iteration: state.round }, `[${spec.label}] repetition guard activated`),
				},
			],
		},
		model: {
			// The last call gets the user's signal only: a run that ran out of time or budget still
			// owes its answer, and the deadline would cancel that request too.
			signal: (call) => (call === "round" ? runSignal : ctx.abortSignal),
			open: ({ messages, withTools, signal }) => {
				refreshLoadedTools();
				// A tool the run has used up is withdrawn. It may still be called, and then says why.
				const usedUp = new Set(
					allowedBuiltins.filter((tool) => tool.usedUp?.()).map((tool) => tool.name)
				);
				const offered = nestedTools.filter((tool) => !usedUp.has(tool.function.name));
				offeredNames = offered.map((tool) => tool.function.name);
				const request: ChatCompletionCreateParamsNonStreaming = {
					...base,
					stream: false,
					messages: endOnUserTurn(messages, "sub-agent"),
					// Omitting `tools` entirely is what forces the final summary: the
					// budget prompt alone is a suggestion the model can ignore; an
					// absent tool list is a constraint it can't.
					...(withTools && offered.length > 0
						? { tools: offered, tool_choice: "auto" as const }
						: {}),
				};
				const sendWith = (headers: Record<string, string>) =>
					sendNonStreaming(
						deps.openai,
						request,
						{ signal, headers: { ...headers, ...sessionHeaders }, timeout: NESTED_CALL_TIMEOUT_MS },
						deps.reportUsage
					);
				return deps.refreshAuth
					? deps.refreshAuth(deps.requestHeaders).then(sendWith)
					: sendWith(deps.requestHeaders);
			},
			// When the schedule runs out the error surfaces — with instructions to wait, so the
			// model reaches for the wait tool instead of hammering the sub-agent again.
			onBackoff: ({ attempt, delayMs, err, round }) => {
				logger.warn(
					{ attempt, delayMs, iteration: round, err: String(err) },
					`[${spec.label}] upstream failure; backing off in-loop`
				);
				const cause = isRateLimitError(err) ? "Rate limited" : "Upstream error";
				emitProgress(round, `${cause} — retrying in ${Math.round(delayMs / 1000)}s`);
			},
			failed: (err, { round }, { call }) => {
				// The forced summary's failure is the ending's to report.
				if (call === "last") throw err;
				if (ctx.abortSignal?.aborted) return { result: { error: "Aborted by user" } };
				if (timedOut()) return { end: timeSummary(announceTime) };
				const message = err instanceof Error ? err.message : String(err);
				logger.warn(
					{ err: message, iteration: round },
					`[${spec.label}] sub-agent LLM call failed`
				);
				if (keptAnswer !== undefined) return { result: fallBack(keptAnswer) };
				const failure = classifyGatewayError(err);
				if (failure.kind === "quota") {
					const notice = quotaNoticeForModel(failure);
					return { result: { error: `${spec.displayName} could not run. ${notice}` } };
				}
				if (failure.kind === "rate_limit") return { result: { error: spec.failure.rateLimited } };
				return { result: { error: `${spec.displayName} agent LLM error: ${message}` } };
			},
			// Wire-safe rebuild: only role/content/tool_calls go back. The raw
			// message can carry provider fields (reasoning_content and friends)
			// that OpenAI-compatible backends reject when echoed; content is
			// always present — the streamed preamble, else null. Omitting the key
			// reads as `undefined` on backends that validate presence (llmbase
			// 400s), and "" breaks the kind that rejects empty text next to
			// tool_calls.
			assistantMessage: (reply, calls) => ({
				role: "assistant",
				// Same guard as the parent loop: an unparseable payload echoed back
				// 400s every later request of the run. See withParseableArguments.
				tool_calls: withParseableArguments(calls),
				content:
					typeof reply.content === "string" && reply.content.trim().length > 0
						? reply.content
						: null,
			}),
		},
		accounting: {
			tokens: (reply, messages) =>
				reply.totalTokens ??
				// No usage from this provider: a rough absolute estimate keeps the
				// budget stop functional instead of never firing.
				Math.ceil(JSON.stringify(messages).length / 4),
		},
		// In this order, as the chat's: a reply that was cut is asked to finish before what it wrote
		// is judged, and markup is looked at once the cut retries are spent.
		repairs: [
			truncatedCallRepair({
				label: spec.label,
				// A sub-agent's calls run without the conversation, so `$file` is refused there.
				fileRefs: false,
				tooLarge: "say in your answer that it is too large to send",
				discardsCalls: false,
			}),
			lengthCutRepair({ name: "lengthCut", max: MAX_LENGTH_CUT_RETRIES, label: spec.label }),
			leakedMarkupRepair({
				toolNames: () => offeredNames,
				label: spec.label,
				effect: "no tool ran, and your answer would have been that broken markup",
				discardsCalls: false,
				needsTool: true,
				finalAnswer: {
					keep: (answer, state) => {
						keptAnswer = answer;
						cutsWhenKept = state.repairs.get("lengthCut") ?? 0;
					},
				},
			}),
		],
		finish: (reply, state, exhausted) => {
			const content = reply.content ?? "";
			emitProgress(state.round + 1, spec.progress.done);
			// Asked again and worse off: nothing to read, a call as text once more, or cut.
			const worse =
				!visibleOf(content) ||
				exhausted.has("leakedMarkup") ||
				reply.finishReason === "length" ||
				cutSinceKept(state);
			if (keptAnswer !== undefined && worse) return fallBack(keptAnswer);
			return content ? { resultText: content } : { error: spec.failure.noSummary };
		},
		calls: {
			tools,
			open: async ({ reply, calls, thread }) => {
				let repeated = false;
				const allowedCalls: NormalizedToolCall[] = [];
				const refusedCalls: LoggedCall[] = [];
				const refusals: ChatCompletionMessageParam[] = [];
				const repeatCounts = new Map<string, number>();
				let callsLeft =
					spec.maxCalls === undefined ? Number.POSITIVE_INFINITY : spec.maxCalls - callsMade();
				for (const call of calls) {
					const name = call.function?.name ?? "";
					const rawArguments = call.function?.arguments ?? "";
					// Past the limit: answered (every call id needs an answer) and not run.
					if (callsLeft <= 0) {
						const reason = `${CALL_LIMIT_PREFIX} A run may make ${spec.maxCalls} tool calls.`;
						refusals.push({ role: "tool", tool_call_id: call.id, content: reason });
						refusedCalls.push({
							id: call.id,
							name,
							arguments: rawArguments,
							repeatCount: 1,
							reason,
						});
						continue;
					}
					callsLeft -= 1;
					// Counted before the allowlist splits them: a refused call repeated is
					// the loop this log exists to make visible, and it never reaches the
					// executor to be counted later.
					const key = `${name}|${stableStringify(parseToolArguments(rawArguments) ?? rawArguments)}`;
					const count = (callCounts.get(key) ?? 0) + 1;
					callCounts.set(key, count);
					if (count >= REPETITION_THRESHOLD) repeated = true;
					repeatCounts.set(call.id, count);

					if (!grantCovers(offer, name)) {
						refusals.push({
							role: "tool",
							tool_call_id: call.id,
							content: (offer.refusal ?? defaultRefusal)(name),
						});
						refusedCalls.push({ id: call.id, name, arguments: rawArguments, repeatCount: count });
						continue;
					}
					allowedCalls.push({ id: call.id, name, arguments: rawArguments });
				}
				const immediate: NormalizedToolCall[] = [];
				const reviewed: NormalizedToolCall[] = [];
				const gated: NormalizedToolCall[] = [];
				// Auto: what would need a card goes to the reviewer first, all calls of the round at once.
				const reviewer = deps.toolApproval?.reviewer;
				const mustPass = new Map(allowedCalls.map((call) => [call, toolToReview(call)]));
				const allowedByReviewer = new Set<NormalizedToolCall>();
				if (reviewer) {
					await Promise.all(
						allowedCalls.map(async (call) => {
							const ask = builtinNames.has(call.name)
								? mustPass.get(call)
									? { tool: call.name, args: parseToolArguments(call.arguments) ?? {} }
									: null
								: subAgentCallAsk(deps.mapping, deps.toolApproval, deps.servers, call);
							if (!ask) return;
							try {
								const v = await reviewer.review(
									{
										tool: ask.tool,
										args: ask.args,
										...(freshToken ? { freshToken } : {}),
										context: reviewContextForCall({
											call,
											round: calls,
											thread,
											userMessages: deps.reviewUserMessages,
											explanation: typeof reply.content === "string" ? reply.content : "",
											args: ask.args,
										}),
									},
									ctx.abortSignal
								);
								if (!v.allow) return;
								allowedByReviewer.add(call);
								mustPass.get(call)?.reviewed?.(ask.args);
							} catch (err) {
								// A reviewer that fails is a card, never a silent allow.
								logger.warn({ err: String(err) }, `[${spec.label}] the tool reviewer failed`);
							}
						})
					);
				}
				for (const call of allowedCalls) {
					if (allowedByReviewer.has(call)) reviewed.push(call);
					else if (mustPass.get(call)) {
						// Refused as under Ask: a sub-agent's own tools never open a card, and one page
						// left out does not end a background task as waiting for the user.
						const reason = deps.toolApproval?.unattended
							? unattendedRefusalText(call.name)
							: subAgentRefusalText(call.name);
						refusals.push({ role: "tool", tool_call_id: call.id, content: `Error: ${reason}` });
						refusedCalls.push({
							...call,
							repeatCount: repeatCounts.get(call.id) ?? 1,
							reason,
						});
					} else (callAsk(call) ? gated : immediate).push(call);
				}
				return {
					repeatCounts,
					repeated,
					done: refusals,
					refusedCalls,
					immediate,
					reviewed,
					gated,
				};
			},
			settle,
		},
	};
}
