import { requestedAddress } from "#lib/utils/webAddress.ts";
import type { BuiltinTool, BuiltinToolContext, BuiltinToolResult } from "./types";
import {
	APPROVAL_REFUSAL_PREFIX,
	makeTruncator,
	runNestedAgent,
	type NestedAgentBuiltinTool,
	type NestedAgentDeps,
	type NestedAgentObserver,
	type NestedAgentSpec,
} from "./nestedAgent";
import {
	BACKGROUND_ARG_DESCRIPTION,
	DELEGATE_PREPROMPT,
	RESEARCH_PREPROMPT,
} from "./backgroundTaskPrompt";
import { WEB_SEARCH_TOOL_NAME } from "./gatewaySearchTool";
import { WEB_FETCH_TOOL_NAME } from "./fetchUrlUtils";
import { WEB_FETCH_STRUCTURED_TOOL_NAME } from "./webFetchStructuredTool";
import { describeCall, parseJson, singleLine } from "./describeCall";
import { SUBAGENT_HOLD_GRACE_MS } from "#lib/server/generation/subAgentTime.ts";
import { LOAD_TOOLS_TOOL_NAME } from "./loadToolsTool";
import { logger } from "#lib/server/logger.ts";
import {
	registerLiveSubAgent,
	unregisterLiveSubAgent,
	type HandoffAnswer,
	type LiveSubAgent,
} from "#lib/server/backgroundTasks/liveSubAgents.ts";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { PausedCard, SubAgentRun } from "#lib/types/SubAgentRun.ts";
import { pauseSubAgent } from "./subAgentApprovals";
import { createTranscriptWriter } from "#lib/server/subAgentTranscripts/writer.ts";
import {
	MessageUpdateType,
	type MessageSubAgentUpdate,
	type SubAgentStep,
	type SubAgentStatus,
} from "#lib/types/MessageUpdate.ts";

export { describeCall, singleLine };

export const DELEGATE_TOOL_NAME = "delegate";
export const RESEARCH_TOOL_NAME = "research";

/** Sub-agents running at once in one turn; a further call is refused. */
export const MAX_PARALLEL_SUBAGENTS = 3;
/** Sub-agents one turn may start in all; a further call is refused. */
export const MAX_SUBAGENTS_PER_TURN = 10;
/** Tool calls one sub-agent run may make; it then answers with what it has. */
export const SUBAGENT_MAX_CALLS = 100;
/** Rounds: only the loop's structural bound, out of reach of the call limit (repairs add a few). */
export const SUBAGENT_MAX_ROUNDS = SUBAGENT_MAX_CALLS + 10;
/** Wall-clock limit for one sub-agent run. There is no limit on its tokens. */
export const SUBAGENT_TIMEOUT_MS = 30 * 60_000;

export const TITLE_MAX = 60;
export const TASK_MIN_CHARS = 12;
export const TASK_MAX_CHARS = 20_000;
const MAX_SOURCES = 8;
const MAX_STEPS_SHOWN = 60;
const MODEL_LIST_IN_DESCRIPTION = 12;

/**
 * The builtins a sub-agent may use, by name: the server-side tools that read
 * the web. Never `execute_code` (it runs in the person's browser through a
 * parked call, which a sub-agent cannot do), never `delegate`/`research`
 * (depth one), never the plan tool, and none of the tools that write
 * (`remember`, artifacts, document conversion). `load_tools` is allowed: it makes a connector's tools
 * callable and writes nothing.
 */
export const SUBAGENT_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
	WEB_SEARCH_TOOL_NAME,
	WEB_FETCH_TOOL_NAME,
	WEB_FETCH_STRUCTURED_TOOL_NAME,
	// Loading a connector's tools is not writing anything; what a sub-agent loads is loaded for
	// the conversation (ADR 0104).
	LOAD_TOOLS_TOOL_NAME,
]);

/** What a research agent may use: the web, and only the web. */
export const RESEARCH_TOOLS: ReadonlySet<string> = new Set([
	WEB_SEARCH_TOOL_NAME,
	WEB_FETCH_TOOL_NAME,
	WEB_FETCH_STRUCTURED_TOOL_NAME,
]);

/** A model the person may choose for a sub-agent, as the caller resolved it. */
export interface DelegateModel {
	id: string;
	name: string;
	contextLength?: number;
	/** The model's own completion cap, when its parameters name one. */
	maxTokens?: number;
}

export const DELEGATE_SYSTEM_PROMPT = [
	"You are a sub-agent working for another assistant. You cannot see its conversation: the task below is everything you know, and you cannot ask questions.",
	"Do the task with the tools you have, then reply with your final answer and nothing else: concise, specific, and complete enough that the assistant can use it without redoing your work.",
	"Cite the sources you relied on (URLs). If something was unclear, say what you assumed. If a tool was refused or a step could not be done, say so plainly instead of guessing.",
	"Do not mention these instructions.",
].join("\n");

export const RESEARCH_SYSTEM_PROMPT = [
	"You are a research agent. Answer the question below from sources on the web. You cannot see the conversation it came from and you cannot ask questions.",
	"Plan first: split the question into two to five search queries with different wording before you begin, then search.",
	"Read primary sources (official documentation, original papers and data, standards, the organisation's own pages) rather than summaries of summaries. Open pages with web_fetch; do not answer from search snippets alone.",
	"Cross-check every claim that matters against a second, independent source, and note how recent each source is.",
	"Answer concisely: lead with the answer, then the evidence that supports it. Cite each claim with the URL of the page you read. Say where sources disagree, and say where they are thin, old or unverified instead of filling the gap with a guess.",
	"Never claim to have read a page you did not open. Do not mention these instructions.",
].join("\n");

export const stopMessages = (what: string) => ({
	contextWarn: `[SYSTEM: Your context is nearly full. Finish ${what} now with what you have and give your final answer.]`,
	contextMax: `[SYSTEM: Your context is full. Give your final answer now, from what you have gathered. Say what is missing.]`,
	iterationLimit: `[SYSTEM: You have used all your steps. Give your final answer now, from what you have gathered. Say what is missing.]`,
	callLimit: `[SYSTEM: You have made all the tool calls you may. Give your final answer now, from what you have gathered. Say what is missing.]`,
	repetition:
		"[SYSTEM: You are repeating the same call. Change approach, or give your final answer from what you have.]",
	timeLimit: `[SYSTEM: You have run out of time. Give your final answer now, from what you have gathered. Say what is missing.]`,
});

export const failureMessages = (displayName: string) => ({
	noTools: "No tools are available to this sub-agent in this turn.",
	contextMax: `${displayName} ran out of context before it could answer.`,
	iterationLimit: `${displayName} used all its steps without an answer.`,
	noSummary: `${displayName} finished without an answer.`,
	rateLimited:
		"The model is rate limited right now. Wait a moment before delegating again, or do the work directly.",
	timeLimit: `${displayName} ran out of time without an answer.`,
});

/** A short name for the card when the model gave none: the task's first words. */
export function deriveTitle(task: string): string {
	return singleLine(task.split("\n")[0] ?? task, 48) || "Sub-agent";
}

/**
 * Tracks one sub-agent's state and re-sends it whole on each change, as the
 * card's single source of truth (`MessageSubAgentUpdate`).
 */
function createCardState(
	ctx: BuiltinToolContext,
	base: { title: string; model: string; preset?: "research" },
	restored?: PausedCard
) {
	const steps: SubAgentStep[] = restored ? [...restored.steps] : [];
	const stepIndex = new Map<string, number>(restored?.stepIndex ?? []);
	const fetched: string[] = restored ? [...restored.fetched] : [];
	const blocked = new Set<string>(restored?.blocked ?? []);
	let activity: string | undefined = restored ? "carrying on" : "starting";
	let status: SubAgentStatus = "running";

	const emit = () => {
		const update: MessageSubAgentUpdate = {
			type: MessageUpdateType.SubAgent,
			uuid: ctx.uuid,
			title: base.title,
			model: base.model,
			...(base.preset ? { preset: base.preset } : {}),
			status,
			...((status === "running" || status === "waiting") && activity ? { activity } : {}),
			steps: steps.slice(-MAX_STEPS_SHOWN),
		};
		ctx.elicitationSink?.emit(update);
	};

	const observer: NestedAgentObserver = {
		calling(calls) {
			for (const call of calls) {
				const { label } = describeCall(call.name, call.arguments);
				stepIndex.set(call.id, steps.length);
				steps.push({ tool: call.name, label, outcome: "running" });
			}
			const last = calls.at(-1);
			if (last) activity = describeCall(last.name, last.arguments).activity;
			emit();
		},
		step(step) {
			const at = stepIndex.get(step.id);
			const { label } = describeCall(step.name, step.arguments);
			const entry: SubAgentStep = { tool: step.name, label, outcome: step.outcome };
			if (at !== undefined && steps[at]) steps[at] = entry;
			else steps.push(entry);
			if (step.outcome === "ok" && step.name === WEB_FETCH_TOOL_NAME) {
				const url = requestedAddress(parseJson(step.arguments).url);
				if (url && !fetched.includes(url)) fetched.push(url);
			}
			if (step.error?.startsWith(APPROVAL_REFUSAL_PREFIX)) {
				const named = /\(([^)]+)\)/.exec(step.error)?.[1];
				blocked.add(named ?? step.name);
			}
			emit();
		},
		activity(text) {
			activity = singleLine(text, 80);
			emit();
		},
	};

	return {
		observer,
		emit,
		fetched,
		blocked,
		/** What a run resumed elsewhere needs to carry on this card. */
		snapshot(): PausedCard {
			return {
				title: base.title,
				model: base.model,
				...(base.preset ? { preset: base.preset } : {}),
				steps: [...steps],
				stepIndex: [...stepIndex],
				fetched: [...fetched],
				blocked: [...blocked],
			};
		},
		/** Paused on a call the person has to approve (ADR 0147). */
		waiting() {
			status = "waiting";
			activity = "waiting for your approval";
			emit();
		},
		/** The ask could not be shown: the run carries on without it. */
		running() {
			status = "running";
			activity = "carrying on";
			emit();
		},
		finish(next: SubAgentStatus) {
			status = next;
			activity = undefined;
			// Calls still marked running when the run ended were cut short.
			for (const [i, s] of steps.entries()) {
				if (s.outcome === "running") steps[i] = { ...s, outcome: "error" };
			}
			emit();
		},
	};
}

interface SharedState {
	deps?: NestedAgentDeps;
	active: number;
	/** Started this turn, finished or not: the per-turn cap counts these. */
	started: number;
}

interface RunParams {
	/** Offered the `background` argument and the "Continue in background" move (ADR 0143). */
	background?: boolean;
	label: string;
	displayName: string;
	title: string;
	task: string;
	systemPrompt: string;
	allowed: Set<string>;
	preset?: "research";
	model?: DelegateModel;
	droppedTools?: string[];
}

/** The completion base for another model: its own id and caps, none of the main model's sampling. */
export function baseForModel(model: DelegateModel): NestedAgentDeps["completionBase"] {
	return {
		model: model.id,
		stream: true,
		...(model.maxTokens ? { max_tokens: model.maxTokens } : {}),
	};
}

async function runSubAgent(
	state: SharedState,
	models: DelegateModel[],
	params: RunParams,
	ctx: BuiltinToolContext,
	/** A paused run to carry on, with the person's answer about the call it asked on (ADR 0147). */
	resume?: { run: SubAgentRun; allow: boolean }
): Promise<BuiltinToolResult> {
	const deps = state.deps;
	if (!deps) return { error: "Sub-agents are not available in this turn." };
	if (ctx.abortSignal?.aborted) return { error: "Aborted by user" };
	// The caps count what a turn starts: a run carried on after an answer was counted when it began.
	if (!resume && state.started >= MAX_SUBAGENTS_PER_TURN) {
		return {
			error:
				`This turn has already started ${MAX_SUBAGENTS_PER_TURN} sub-agents, the most one turn may. ` +
				"Finish the rest yourself, or tell the person what is left.",
		};
	}
	if (state.active >= MAX_PARALLEL_SUBAGENTS) {
		return {
			error:
				`At most ${MAX_PARALLEL_SUBAGENTS} sub-agents can run at once. ` +
				"Wait for these to return, then delegate the rest, or do it yourself.",
		};
	}

	const runDeps: NestedAgentDeps = params.model
		? {
				...deps,
				completionBase: baseForModel(params.model),
				contextLengthTokens: params.model.contextLength,
			}
		: deps;
	const modelId = params.model?.id ?? deps.completionBase.model;
	const modelLabel = params.model?.name ?? models.find((m) => m.id === modelId)?.name ?? modelId;

	const card = createCardState(
		ctx,
		{
			title: params.title,
			model: modelLabel,
			...(params.preset ? { preset: params.preset } : {}),
		},
		resume?.run.card
	);
	// What the sub-agent did, kept for the side pane.
	const transcript = createTranscriptWriter({
		conversationId: ctx.conversationId,
		messageId: ctx.messageId,
		uuid: ctx.uuid,
		title: params.title,
		model: modelLabel,
		preset: params.preset,
		builtins: new Set(deps.hostBuiltinTools.map((tool) => tool.name)),
		resumed: resume?.run.paused,
	});
	// Its allowlist, plus the connector tools it loads: what a pause or a move has to keep.
	let toolList = () => [...params.allowed];
	const spec: NestedAgentSpec = {
		label: params.label,
		displayName: params.displayName,
		systemPrompt: params.systemPrompt,
		task: params.task,
		allowedTools: params.allowed,
		onToolList: (current) => {
			toolList = current;
		},
		maxIterations: SUBAGENT_MAX_ROUNDS,
		maxCalls: SUBAGENT_MAX_CALLS,
		deadlineMs: SUBAGENT_TIMEOUT_MS,
		observer: card.observer,
		truncateOutput: makeTruncator(12_000, 8_000, 3_000),
		stop: stopMessages("the task"),
		failure: failureMessages(params.displayName),
		progress: { start: `${params.displayName} started`, done: `${params.displayName} finished` },
		// A call that needs the person's approval pauses the run and asks through this turn's card,
		// when there is a turn to park (ADR 0147). Without one the call is refused, as ever.
		...(ctx.conversationId && ctx.messageId && ctx.elicitationSink
			? {
					relay: {
						pause: (paused, ask) => {
							transcript.paused(paused);
							return pauseSubAgent({
								ctx,
								tool: params.label === "research" ? "research" : "delegate",
								params: {
									title: params.title,
									allowed: toolList(),
									...(params.model ? { model: params.model.id } : {}),
									...(params.droppedTools ? { dropped: params.droppedTools } : {}),
								},
								paused,
								ask,
								card,
							});
						},
					},
				}
			: {}),
		...(resume ? { resume: { paused: resume.run.paused, allow: resume.allow } } : {}),
	};

	state.active += 1;
	if (!resume) state.started += 1;
	if (resume) card.running();
	else card.emit();

	// The user may ask this call to carry on as a background task (`liveSubAgents.ts`): the loop
	// then stops at once, and its thread so far becomes the task's. The loop runs on its own
	// signal, which a Stop of the turn also ends, so a task never inherits a turn's stop.
	const ownAbort = new AbortController();
	const stopWithTurn = () => ownAbort.abort();
	ctx.abortSignal?.addEventListener("abort", stopWithTurn, { once: true });
	let thread: ChatCompletionMessageParam[] = [];
	let asked: (() => void) | undefined;
	const handoffAsked = new Promise<"handoff">((resolve) => {
		asked = () => resolve("handoff");
	});
	let live: LiveSubAgent | undefined;
	let movedBy: string | undefined;
	if (!resume && params.background && ctx.userId && ctx.conversationId) {
		const userId = ctx.userId;
		live = {
			uuid: ctx.uuid,
			userId: userId.toString(),
			conversationId: ctx.conversationId.toString(),
			async handoff(appSession): Promise<HandoffAnswer> {
				const { hasRoomForTask } = await import("#lib/server/backgroundTasks/handoff.ts");
				if (!(await hasRoomForTask(userId))) {
					const { TaskLimitError } = await import("#lib/server/backgroundTasks/store.ts");
					const { maxRunningTasksPerUser } = await import("#lib/server/backgroundTasks/limits.ts");
					return {
						ok: false,
						reason: "limit",
						message: new TaskLimitError(maxRunningTasksPerUser()).message,
					};
				}
				movedBy = appSession;
				asked?.();
				return { ok: true };
			},
		};
		registerLiveSubAgent(live);
	}
	spec.onThread = (next) => {
		thread = next;
		transcript.thread(next);
	};
	if (!resume) transcript.start(params.task);

	let outcome: BuiltinToolResult;
	let moved = false;
	// The turn's clocks stop while this works; the extra minutes are for its last answer.
	const workDone = deps.subAgentTime?.working(SUBAGENT_TIMEOUT_MS + SUBAGENT_HOLD_GRACE_MS);
	try {
		const run = runNestedAgent(spec, { ...ctx, abortSignal: ownAbort.signal }, runDeps);
		const first = await Promise.race([
			run.then((result) => ({ result }) as const),
			handoffAsked.then(() => "handoff" as const),
		]);
		if (first === "handoff") {
			ownAbort.abort();
			await run.catch(() => undefined);
			const { moveToBackground } = await import("#lib/server/backgroundTasks/handoff.ts");
			moved = true;
			const appSession = deps.appSession ?? movedBy;
			outcome = await moveToBackground({
				ctx,
				deps: appSession ? { ...deps, appSession } : deps,
				models,
				title: params.title,
				task: params.task,
				allowed: new Set(toolList()),
				model: modelId,
				...(params.preset ? { preset: params.preset } : {}),
				thread,
				movedFrom: ctx.uuid,
			});
		} else {
			outcome = first.result;
		}
	} catch (err) {
		logger.warn({ err: String(err), label: params.label }, "[delegate] sub-agent crashed");
		outcome = {
			error: `${params.displayName} failed: ${err instanceof Error ? err.message : String(err)}`,
		};
	} finally {
		workDone?.();
		state.active -= 1;
		ctx.abortSignal?.removeEventListener("abort", stopWithTurn);
		if (live) unregisterLiveSubAgent(ctx.uuid, live);
	}

	// Paused on a call the person has to approve: the loop is kept, the card says it waits, and the
	// turn parks on the approval. Nothing more to report until it is answered.
	if ("awaitingInput" in outcome) {
		await transcript.finish("waiting");
		return outcome;
	}

	// The transcript is written before the card says the run ended, so the pane's last read has it.
	if (moved) {
		if ("resultText" in outcome) {
			await transcript.finish("background");
			card.finish("background");
			return outcome;
		}
		// It could not be moved: the loop was stopped, so say so.
		await transcript.finish("failed", { error: "error" in outcome ? outcome.error : undefined });
		card.finish("failed");
		return outcome;
	}

	if ("resultText" in outcome) {
		await transcript.finish("done", { answer: outcome.resultText });
		card.finish("done");
		return { resultText: withNotes(outcome.resultText, card, params.droppedTools) };
	}
	const stopped = ctx.abortSignal?.aborted === true;
	await transcript.finish(stopped ? "stopped" : "failed", {
		error: "error" in outcome ? outcome.error : undefined,
	});
	card.finish(stopped ? "stopped" : "failed");
	if ("error" in outcome && card.blocked.size > 0 && !stopped) {
		return { error: `${outcome.error}${approvalNote(card.blocked)}` };
	}
	return outcome;
}

function approvalNote(blocked: Set<string>): string {
	return (
		`\n\n(The sub-agent could not use ${[...blocked].join(", ")}: it needs the person's approval, ` +
		"and only you can ask for it. Call it yourself if you need it.)"
	);
}

/** The answer, plus what only the loop knows: pages it read, tools it was refused. */
function withNotes(
	answer: string,
	card: { fetched: string[]; blocked: Set<string> },
	dropped: string[] | undefined
): string {
	let text = answer.trim();
	const missing = card.fetched.filter((url) => !text.includes(url)).slice(0, MAX_SOURCES);
	if (missing.length > 0)
		text += `\n\nPages the sub-agent read:\n${missing.map((u) => `- ${u}`).join("\n")}`;
	if (card.blocked.size > 0) text += approvalNote(card.blocked);
	if (dropped && dropped.length > 0) {
		text += `\n\n(Left out, because sub-agents cannot use them: ${dropped.join(", ")}.)`;
	}
	return text;
}

/**
 * The model a sub-agent was asked to use: the person's own catalogue only, validated here and not
 * trusted from the model. A custom model is a prompt wrapper around a base and never goes through
 * this path. `undefined` means the conversation's own.
 */
export function resolveSubAgentModel(
	requestedRaw: unknown,
	deps: NestedAgentDeps,
	models: DelegateModel[]
): { model: DelegateModel | undefined } | { error: string } {
	const modelIds = models.map((m) => m.id);
	const requested = typeof requestedRaw === "string" ? requestedRaw.trim() : "";
	if (!requested || requested === deps.completionBase.model) return { model: undefined };
	if (requested.startsWith("custom:")) {
		return { error: "A custom model cannot be used for a sub-agent. Pick a catalogue model." };
	}
	const model = models.find((m) => m.id === requested);
	if (!model) {
		return {
			error:
				`The model '${requested}' is not one you can use here. ` +
				(modelIds.length > 0
					? `Choose one of: ${modelIds.slice(0, 20).join(", ")}, or leave it unset.`
					: "Leave it unset to use this conversation's model."),
		};
	}
	return { model };
}

/** The tools a sub-agent may use: this turn's server-side tools, narrowed to the request. */
export function resolveSubAgentTools(
	deps: NestedAgentDeps,
	requested: unknown
): { allowed: Set<string>; dropped?: string[] } | { error: string } {
	const offered = new Set<string>();
	for (const tool of deps.hostBuiltinTools) {
		if (SUBAGENT_BUILTIN_TOOLS.has(tool.name)) offered.add(tool.name);
	}
	const builtinNames = new Set(deps.hostBuiltinTools.map((t) => t.name));
	for (const tool of deps.mcpTools) {
		if (!builtinNames.has(tool.function.name)) offered.add(tool.function.name);
	}
	let allowed = offered;
	let dropped: string[] | undefined;
	if (Array.isArray(requested) && requested.length > 0) {
		const names = requested.filter((t): t is string => typeof t === "string");
		allowed = new Set(names.filter((name) => offered.has(name)));
		const left = [...new Set(names.filter((name) => !offered.has(name)))];
		if (left.length > 0) dropped = left;
		if (allowed.size === 0) {
			return {
				error: `None of those tools can be used by a sub-agent. Available: ${[...offered].join(", ") || "none this turn"}.`,
			};
		}
	}
	if (allowed.size === 0) return { error: "No tools are available to a sub-agent in this chat." };
	return { allowed, ...(dropped ? { dropped } : {}) };
}

export interface DelegateToolsParams {
	/** The models this person may choose for a sub-agent: tool-capable, never `custom:`. */
	models: DelegateModel[];
	/** Offer the `research` preset too (web search is available this turn). */
	research: boolean;
	/**
	 * Background tasks are available (ADR 0143): the sub-agents take a `background` argument, and a
	 * running one can be moved to the background.
	 */
	background?: boolean;
}

const BACKGROUND_ARG = {
	type: "boolean",
	description: BACKGROUND_ARG_DESCRIPTION,
} as const;

/** Start a sub-agent call as a background task at once (the `background` argument). */
async function startInBackground(
	deps: NestedAgentDeps,
	models: DelegateModel[],
	ctx: BuiltinToolContext,
	input: {
		title: string;
		task: string;
		allowed: ReadonlySet<string>;
		model?: DelegateModel;
		preset?: "research";
	}
): Promise<BuiltinToolResult> {
	const { startBackgroundTask, startedText } =
		await import("#lib/server/backgroundTasks/handoff.ts");
	const { TaskLimitError } = await import("#lib/server/backgroundTasks/store.ts");
	try {
		const started = await startBackgroundTask({
			ctx,
			deps,
			models,
			title: input.title,
			task: input.task,
			allowed: input.allowed,
			...(input.model ? { model: input.model.id } : {}),
			...(input.preset ? { preset: input.preset } : {}),
		});
		return { resultText: startedText(started.id, started.title) };
	} catch (err) {
		if (err instanceof TaskLimitError) return { error: err.message };
		logger.warn({ err: String(err) }, "[delegate] could not start a background task");
		return { error: "The task could not be started. Do the work in this turn." };
	}
}

/**
 * `delegate` and the `research` preset. Both are sub-agent builtins: static
 * definitions, bound to the turn's request plumbing by runMcpFlow. One counter
 * spans them, so three sub-agents run at once however they were started.
 */
export function createDelegateTools(params: DelegateToolsParams): NestedAgentBuiltinTool[] {
	const state: SharedState = { active: 0, started: 0 };
	const bind = (deps: NestedAgentDeps) => {
		state.deps = deps;
	};

	const resumeRun = (run: SubAgentRun, ctx: BuiltinToolContext): Promise<BuiltinToolResult> => {
		const research = run.tool === "research";
		return runSubAgent(
			state,
			params.models,
			{
				label: run.tool,
				displayName: research ? "Research agent" : "Sub-agent",
				title: run.params.title,
				task: "",
				systemPrompt: research ? RESEARCH_SYSTEM_PROMPT : DELEGATE_SYSTEM_PROMPT,
				allowed: new Set(run.params.allowed),
				...(research ? { preset: "research" as const } : {}),
				model: run.params.model ? params.models.find((m) => m.id === run.params.model) : undefined,
				droppedTools: run.params.dropped,
			},
			ctx,
			{ run, allow: run.decision?.allow === true }
		);
	};

	const modelIds = params.models.map((m) => m.id);
	const shown = modelIds.slice(0, MODEL_LIST_IN_DESCRIPTION);
	const modelHint =
		shown.length > 0
			? `Optional: another model, one of ${shown.join(", ")}${modelIds.length > shown.length ? ", …" : ""}. Default: this conversation's model.`
			: "Leave unset: this conversation's model is used.";

	const delegate: NestedAgentBuiltinTool = {
		name: DELEGATE_TOOL_NAME,
		bind,
		resumeRun,
		definition: {
			type: "function",
			function: {
				name: DELEGATE_TOOL_NAME,
				description:
					"Hand a self-contained sub-task to a sub-agent that works on its own, in a fresh context, and " +
					"returns only its final answer. It cannot see this conversation: put everything it needs in `task`. " +
					`Several delegate calls in one step run in parallel (at most ${MAX_PARALLEL_SUBAGENTS}), and a turn may start at most ${MAX_SUBAGENTS_PER_TURN} in all.`,
				parameters: {
					type: "object",
					properties: {
						task: {
							type: "string",
							description:
								"The full brief: the goal, the context, what to return, and any limits. The sub-agent knows nothing else.",
						},
						title: {
							type: "string",
							description: "A few words naming the sub-task, shown to the person.",
						},
						tools: {
							type: "array",
							items: { type: "string" },
							description:
								"Optional: the tools it may use, a subset of this chat's server-side tools (web search, web fetch, connectors). Default: all of them.",
						},
						model: { type: "string", description: modelHint },
						...(params.background ? { background: BACKGROUND_ARG } : {}),
					},
					required: ["task"],
				},
			},
		},
		preprompt: DELEGATE_PREPROMPT,
		async execute(args, ctx) {
			const deps = state.deps;
			if (!deps) return { error: "Sub-agents are not available in this turn." };

			const task = typeof args.task === "string" ? args.task.trim() : "";
			if (task.length < TASK_MIN_CHARS) {
				return {
					error:
						"delegate needs a `task`: the full brief for the sub-agent, which cannot see this conversation.",
				};
			}
			if (task.length > TASK_MAX_CHARS) {
				return { error: `The brief is too long (limit ${TASK_MAX_CHARS} characters). Shorten it.` };
			}
			const titleArg = typeof args.title === "string" ? singleLine(args.title, TITLE_MAX) : "";

			const pickedModel = resolveSubAgentModel(args.model, deps, params.models);
			if ("error" in pickedModel) return { error: pickedModel.error };
			const model = pickedModel.model;
			const pickedTools = resolveSubAgentTools(deps, args.tools);
			if ("error" in pickedTools) return { error: pickedTools.error };
			const { allowed, dropped } = pickedTools;

			if (params.background && args.background === true) {
				return startInBackground(deps, params.models, ctx, {
					title: titleArg || deriveTitle(task),
					task,
					allowed,
					model,
				});
			}

			return runSubAgent(
				state,
				params.models,
				{
					background: params.background,
					label: "delegate",
					displayName: "Sub-agent",
					title: titleArg || deriveTitle(task),
					task,
					systemPrompt: DELEGATE_SYSTEM_PROMPT,
					allowed,
					model,
					droppedTools: dropped,
				},
				ctx
			);
		},
	};

	const tools: NestedAgentBuiltinTool[] = [delegate];
	if (params.research) {
		tools.push({
			name: RESEARCH_TOOL_NAME,
			bind,
			resumeRun,
			definition: {
				type: "function",
				function: {
					name: RESEARCH_TOOL_NAME,
					description:
						"Research a question on the web with a sub-agent that plans queries, reads primary sources, " +
						"cross-checks them and returns a concise, cited answer. Use it for questions that need several " +
						"searches and pages. It sees only the question you give it, so make it self-contained.",
					parameters: {
						type: "object",
						properties: {
							question: {
								type: "string",
								description: "The question to research, with any context needed to understand it.",
							},
							title: {
								type: "string",
								description: "A few words naming the research, shown to the person.",
							},
							...(params.background ? { background: BACKGROUND_ARG } : {}),
						},
						required: ["question"],
					},
				},
			},
			preprompt: RESEARCH_PREPROMPT,
			async execute(args, ctx) {
				const deps = state.deps;
				if (!deps) return { error: "Sub-agents are not available in this turn." };
				const question = typeof args.question === "string" ? args.question.trim() : "";
				if (question.length < TASK_MIN_CHARS) {
					return { error: "research needs a `question`: what to find out, stated in full." };
				}
				if (question.length > TASK_MAX_CHARS) {
					return { error: `The question is too long (limit ${TASK_MAX_CHARS} characters).` };
				}
				const allowed = new Set(
					deps.hostBuiltinTools.map((t) => t.name).filter((name) => RESEARCH_TOOLS.has(name))
				);
				if (allowed.size === 0) {
					return {
						error:
							"Web search is not available in this chat, so there is nothing to research with.",
					};
				}
				const titleArg = typeof args.title === "string" ? singleLine(args.title, TITLE_MAX) : "";
				if (params.background && args.background === true) {
					return startInBackground(deps, params.models, ctx, {
						title: titleArg || deriveTitle(question),
						task: question,
						allowed,
						preset: "research",
					});
				}
				return runSubAgent(
					state,
					params.models,
					{
						background: params.background,
						label: "research",
						displayName: "Research agent",
						title: titleArg || deriveTitle(question),
						task: question,
						systemPrompt: RESEARCH_SYSTEM_PROMPT,
						allowed,
						preset: "research",
					},
					ctx
				);
			},
		});
	}
	return tools;
}

export function isDelegationTool(tool: Pick<BuiltinTool, "name">): boolean {
	return tool.name === DELEGATE_TOOL_NAME || tool.name === RESEARCH_TOOL_NAME;
}
