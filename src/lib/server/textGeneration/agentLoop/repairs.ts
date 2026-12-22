/**
 * Repairs for bad replies, each as data and a detect function that changes nothing; the engine
 * counts the retries.
 */
import { logger } from "#lib/server/logger.ts";
import { thinkBlockPattern } from "#lib/utils/thinkTags.ts";
import { stripThink } from "#lib/utils/stripThink.ts";
import { outsideCode } from "../mcp/outsideCode";
import { hasTruncatedToolCall } from "../mcp/toolArgs";
import type { NormalizedToolCall } from "../mcp/toolInvocation";
import type { ModelReply } from "./modelCall";
import type { Ending, Repair, RepairInput, RunState } from "./types";

/**
 * A reply with no calls, cut by the output limit, is not a finished summary — with reasoning
 * models it usually died mid-think. Nudge it to answer within budget; after `max` cuts, surface
 * whatever content exists rather than looping.
 */
export function lengthCutRepair<U, R>(options: {
	name: string;
	max: number;
	label: string;
}): Repair<U, R> {
	return {
		name: options.name,
		max: options.max,
		detect: ({ reply, state }) => {
			if (reply.toolCalls.length > 0 || reply.finishReason !== "length") return { kind: "none" };
			return {
				kind: "retry",
				append: [
					{
						role: "assistant",
						content:
							reply.content?.trim() || "(Response cut off by the output limit mid-reasoning.)",
					},
					{
						role: "user",
						content:
							"[SYSTEM: Your previous response hit the output limit before it finished. Continue: finish the step or produce the summary now, with minimal further reasoning.]",
					},
				],
				log: (attempt) =>
					logger.warn(
						{ iteration: state.round, attempt },
						`[${options.label}] response cut by the output limit; nudging to finish`
					),
			};
		},
	};
}

// The chat turn's repairs, in the order its policy lists them. Sub-agents share
// `truncatedCallRepair` and `leakedMarkupRepair`, with their own wording.

/** The part of a completion's reply a person reads, with reasoning blocks removed. */
export const visibleOf = (text: string) => text.replace(thinkBlockPattern("g"), "").trim();

/**
 * What the model is told when a tool call was cut off by the output limit. The cause is nearly
 * always an argument that is too large for one reply (file content pasted inline), so the way out
 * is named: a `{"$file": ...}` reference, a split, or saying it is too large. `tooLarge` is how the
 * run says that: the chat tells the user, a sub-agent says it in its answer. Exported for the test.
 */
export function truncatedToolCallNudge(
	fileRefs: boolean,
	tooLarge = "tell the user it is too large to send"
): string {
	const way = fileRefs
		? 'If the content is a file (an attachment, or one you saved in the sandbox), pass it by reference instead: use {"$file": "<name>"} for text, or {"$file": "<name>", "encoding": "base64"} for binary, where the argument expects the content, and the server fills it in. Otherwise split the work across several smaller calls, or ' +
			`${tooLarge}.`
		: `Split the work across several smaller calls, or ${tooLarge}.`;
	return `[SYSTEM: Your previous response hit the output limit before the tool call was complete, so the call was discarded and nothing was sent. The arguments were too large for one reply. Do not inline large or binary content again. ${way}]`;
}

const TRUNCATED_CALL = "truncatedCall";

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

/** Whether a truncated call was given up on, so this reply's calls are not run. */
export const discardedTruncatedCalls = (exhausted: ReadonlySet<string>) =>
	exhausted.has(TRUNCATED_CALL);

/** No calls will run for this reply: it has none, or they were given up on. */
const answersWithText = ({ reply, exhausted }: RepairInput) =>
	discardedTruncatedCalls(exhausted) || reply.toolCalls.length === 0;

/** Whether a reply stopped before an answer a person can read. */
export function cutShort(reply: ModelReply, discarded: boolean) {
	const content = reply.content ?? "";
	const thinkOnlyAnswer = visibleOf(content).length === 0 && content.trim().length > 0;
	const cut = (reply.finishReason === "length" || thinkOnlyAnswer) && !discarded;
	return { cut, thinkOnlyAnswer };
}

/** A call cut off by the output limit is not run: the model is told why and asked again. */
export function truncatedCallRepair<U, R>(options: {
	label: string;
	/** Whether this run's calls resolve `{"$file": ...}` references. */
	fileRefs: boolean;
	/** See `truncatedToolCallNudge`. */
	tooLarge?: string;
	/**
	 * After the last retry, drop the reply's calls. Otherwise they are handed on: a broken one is
	 * answered with a tool error and the run goes on.
	 */
	discardsCalls: boolean;
}): Repair<U, R> {
	return {
		name: TRUNCATED_CALL,
		max: MAX_TRUNCATED_TOOL_CALL_RETRIES,
		discardsCallsWhenExhausted: options.discardsCalls,
		onExhausted: (state) =>
			logger.warn(
				{ loop: state.round },
				`[${options.label}] tool call truncated repeatedly; ${
					options.discardsCalls ? "answering without running it" : "handing it on as it is"
				}`
			),
		detect: ({ reply, state }) => {
			// A reply that was not streamed has no fragments: its calls are all there is.
			const calls =
				reply.fragments ??
				reply.toolCalls.map((call) => ({
					name: call.function?.name,
					arguments: call.function?.arguments,
				}));
			if (!hasTruncatedToolCall(reply.finishReason, calls)) {
				return { kind: "none" };
			}
			return {
				kind: "retry",
				append: [
					// Not optional: a tool-only response leaves no visible content, and
					// without this turn the nudge below is a second consecutive user
					// message, which providers enforcing alternating roles reject —
					// failing the very retry meant to recover the call.
					{
						role: "assistant",
						content: visibleOf(reply.content ?? "") || "(Tool call cut off by the output limit.)",
					},
					{ role: "user", content: truncatedToolCallNudge(options.fileRefs, options.tooLarge) },
				],
				log: (attempt) =>
					logger.warn(
						{ loop: state.round, attempt },
						`[${options.label}] tool call truncated by the output limit; retrying`
					),
			};
		},
	};
}

/**
 * The round produced no real tool calls, but the model wrote the execute_code call as markup in
 * its reply. Recorded live (2026-09-15, glm-5.3-flash): the same prompt made a real tool call in
 * one conversation and, in the next, leaked the markup twice across two turns — the leaked-markup
 * correction below fired and did not help, because a model that re-invents the syntax cannot be
 * corrected into compliance. Parsing the block out and dispatching it as an ordinary tool call is
 * the only fallback that gets that model the result; everything downstream (parking row, card,
 * cap, resume) is the standard path. The guards — offered tool, well-formed block, not inside a
 * fence or code span, exactly one, once per run — live in `recover`
 * (recoverLeakedExecuteCodeCall), because a false positive runs code the model never meant to run.
 */
export function leakedExecuteCodeRepair<U, R>(options: {
	/** Most calls recovered in a run. */
	max: number;
	toolOffered(): boolean;
	recover(input: { content: string; toolOffered: boolean }): NormalizedToolCall | null;
}): Repair<U, R> {
	return {
		name: "leakedExecuteCode",
		max: options.max,
		detect: ({ reply, state, exhausted }) => {
			if (discardedTruncatedCalls(exhausted) || reply.toolCalls.length > 0) {
				return { kind: "none" };
			}
			const call = options.recover({
				content: stripThink(reply.content ?? ""),
				toolOffered: options.toolOffered(),
			});
			if (!call) return { kind: "none" };
			return {
				kind: "calls",
				calls: [
					{
						id: call.id,
						type: "function",
						function: { name: call.name, arguments: call.arguments },
					},
				],
				log: () =>
					logger.warn(
						{ loop: state.round },
						"[mcp] execute_code call recovered from reply markup; dispatching it as a real call"
					),
			};
		},
	};
}

/**
 * Tools ran and the model then wrote nothing a person can read (its answer, if any, is in its
 * reasoning): asking the same model again with the same tools is how this turn got here. One call
 * with the tools taken away. Gated on tool rounds: without tools in the turn there is nothing to
 * answer "with what you have", and the cut-answer retry already covers it.
 */
export function emptyFinalRoundRepair<U, R>(end: (rounds: number) => Ending<U, R>): Repair<U, R> {
	return {
		name: "emptyFinalRound",
		detect: (input) => {
			const { reply, state, exhausted } = input;
			if (
				!answersWithText(input) ||
				discardedTruncatedCalls(exhausted) ||
				state.roundsWithCalls === 0 ||
				visibleOf(reply.content ?? "").length > 0
			) {
				return { kind: "none" };
			}
			return { kind: "answerWithoutTools", end: end(state.round + 1) };
		},
	};
}

/**
 * A response cut by the output limit is not an answer. With a reasoning model it usually ends
 * inside the think block, so finalizing it reports a half-thought as a finished turn. The same
 * failure arrives without the "length" signal when the stream dies mid-think, so a think-only
 * response counts as cut regardless of finish_reason. Retry once, telling the model to answer with
 * its remaining budget; a second cut finalizes as interrupted rather than pretending completion.
 */
export function cutAnswerRepair<U, R>(): Repair<U, R> {
	return {
		name: "cutAnswer",
		max: MAX_CUT_ANSWER_RETRIES,
		detect: (input) => {
			const { reply, state, exhausted } = input;
			if (!answersWithText(input)) return { kind: "none" };
			const { cut, thinkOnlyAnswer } = cutShort(reply, discardedTruncatedCalls(exhausted));
			if (!cut) return { kind: "none" };
			const { finishReason } = reply;
			return {
				kind: "retry",
				append: [
					{
						role: "assistant",
						content:
							visibleOf(reply.content ?? "") ||
							"(Response ended mid-reasoning, before a visible answer.)",
					},
					{
						role: "user",
						content:
							finishReason === "length"
								? "[SYSTEM: Your previous response hit the output limit before it finished — most of it was internal reasoning. Give your final answer now, with minimal further reasoning and the answer itself kept concise.]"
								: "[SYSTEM: Your previous response ended while still inside internal reasoning, so no visible answer was produced. Give your final answer now, with minimal further reasoning and the answer itself kept concise.]",
					},
				],
				log: (attempt) =>
					logger.warn(
						{ loop: state.round, attempt, finishReason, thinkOnlyAnswer },
						"[mcp] response ended before a visible answer; retrying"
					),
			};
		},
	};
}

/**
 * The tool call a reply writes as text, if it does: an opening tag of one of `names`, or else the
 * closing markers of a call (then without a name). `ignoreCode` leaves fenced blocks and code
 * spans out.
 */
export function leakedCallIn(
	content: string,
	names: string[],
	ignoreCode: boolean
): { name?: string } | null {
	const visible = visibleOf(content);
	const visibleContent = ignoreCode ? outsideCode(visible) : visible;
	// A whole opening tag, not a prefix: content like <hf_jobs_output> is
	// ordinary text, not a leaked call to hf_jobs.
	const name = names.find((candidate) =>
		new RegExp(`<${candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s/>]`).test(visibleContent)
	);
	if (name) return { name };
	// The name is not always there to find. GLM-class templates write it as
	// plain text after `<tool_call>`, so a provider that half-parses the
	// block strips the name along with the opening tag and leaks the tail —
	// `args</arg_key><arg_value>{…}</arg_value></tool_call>`, which names
	// nothing this loop advertises. The closing markers are what survive, so
	// they are what this matches; an opening tag alone stays ordinary text,
	// which keeps prose that merely mentions the syntax out of it.
	return LEAKED_CALL_MARKUP.test(visibleContent) ? {} : null;
}

/**
 * A tool call written into the reply as markup called nothing: the round ended with no
 * tool_calls, so whatever the text promises never happened, and the user would get broken markup
 * instead of a working control. Retry once with the correction; the retried round's FinalAnswer
 * replaces the leaked text client-side.
 */
export function leakedMarkupRepair<U, R>(options: {
	/** Only names really callable this run can make "<name" mean a call that never happened. */
	toolNames(): string[];
	label: string;
	/** What the leaked text came to, as the model is told it. */
	effect: string;
	/**
	 * Whether a reply whose truncated calls were dropped counts as one without calls. False for a
	 * run that hands them on (`truncatedCallRepair`).
	 */
	discardsCalls: boolean;
	/** Say nothing when no tool is on offer: there is no call the model could make instead. */
	needsTool?: boolean;
	/**
	 * For a run whose final reply is its whole result, which a retry must not lose: markup in code
	 * is not looked at, the model is told to send a quoting answer again, and `keep` is given the
	 * reply the retry is to replace.
	 */
	finalAnswer?: { keep(answer: string, state: RunState): void };
}): Repair<U, R> {
	return {
		name: "leakedMarkup",
		max: MAX_LEAKED_TOOL_CALL_RETRIES,
		detect: (input) => {
			const { reply, state } = input;
			const noCalls = options.discardsCalls ? answersWithText(input) : reply.toolCalls.length === 0;
			if (!noCalls) return { kind: "none" };
			const names = options.toolNames();
			if (options.needsTool && names.length === 0) return { kind: "none" };
			const content = reply.content ?? "";
			const leaked = leakedCallIn(content, names, Boolean(options.finalAnswer));
			if (!leaked) return { kind: "none" };
			const leakedToolName = leaked.name;
			return {
				kind: "retry",
				append: [
					{ role: "assistant", content },
					{
						role: "user",
						content: `[SYSTEM: Your previous response wrote a tool call as text markup (${leakedToolName ? `<${leakedToolName}> tags` : "tool-call tags such as <arg_value> and </tool_call>"}). That text called nothing — ${options.effect}. Respond again: make the call through the function-calling mechanism as a real tool call, and keep tool markup out of your reply text.${options.finalAnswer ? " If that text was a quotation, not a call, send your full answer again." : ""}]`,
					},
				],
				log: (attempt) => {
					options.finalAnswer?.keep(content, state);
					logger.warn(
						{ loop: state.round, tool: leakedToolName ?? "(unnamed)", attempt },
						`[${options.label}] final answer contains tool-call markup; retrying`
					);
				},
			};
		},
	};
}
