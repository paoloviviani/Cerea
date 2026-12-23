/**
 * Turns what a caller already holds into the inputs of `context.ts` (ADR 0156): the user messages
 * of a branch, the calls of a run from its OpenAI-style messages, and a reviewer wrapper that adds
 * the context to each ask. Pure: no I/O.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { Message } from "#lib/types/Message.ts";
import type { ToolReviewer } from "#lib/types/ChatToolReview.ts";
import {
	buildReviewContext,
	type ModelPromptInput,
	type PriorCall,
	type UserMessageInput,
} from "./context";

/** The user-role messages of a branch with their stamped origin, oldest first. */
export function userMessagesOf(
	messages: ReadonlyArray<Pick<Message, "from" | "content" | "origin" | "createdAt">>
): UserMessageInput[] {
	return messages
		.filter((m) => m.from === "user")
		.map((m) => ({
			text: m.content ?? "",
			...(m.origin ? { origin: m.origin } : {}),
			...(m.createdAt ? { at: m.createdAt } : {}),
		}));
}

export function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
					? (part as { text: string }).text
					: ""
			)
			.join("\n");
	}
	return "";
}

/** The most a stored result keeps from each end: a target outside both is not found. */
export const RESULT_KEEP_CHARS = 64 * 1024;

/** A result kept for matching only: its first and its last 64 KB. */
export function capResult(text: string): string {
	return text.length > 2 * RESULT_KEEP_CHARS
		? `${text.slice(0, RESULT_KEEP_CHARS)}\n…\n${text.slice(-RESULT_KEEP_CHARS)}`
		: text;
}

function parseArgs(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return {};
	}
}

export interface RoundCall {
	id: string;
	name: string;
	arguments: string;
}

/**
 * Appends a finished round to a run's call list: each call with the text its tool returned (found
 * by `tool_call_id`). The text is kept for matching only.
 */
export function recordRound(
	into: PriorCall[],
	calls: ReadonlyArray<RoundCall>,
	toolMessages: ReadonlyArray<ChatCompletionMessageParam>
): void {
	const results = new Map<string, string>();
	for (const m of toolMessages) {
		if (m.role === "tool") results.set(m.tool_call_id, capResult(textOfContent(m.content)));
	}
	for (const c of calls) {
		into.push({ name: c.name, args: parseArgs(c.arguments), result: results.get(c.id) ?? "" });
	}
}

/** The calls found in a thread of messages, oldest first, each with its result when there is one. */
export function callsOfThread(
	messages: ReadonlyArray<ChatCompletionMessageParam>
): Array<PriorCall & { id: string }> {
	const results = new Map<string, string>();
	for (const m of messages) {
		if (m.role === "tool") results.set(m.tool_call_id, capResult(textOfContent(m.content)));
	}
	const out: Array<PriorCall & { id: string }> = [];
	for (const m of messages) {
		if (m.role !== "assistant" || !m.tool_calls) continue;
		for (const c of m.tool_calls) {
			if (c.type !== "function") continue;
			out.push({
				id: c.id,
				name: c.function.name,
				args: parseArgs(c.function.arguments),
				result: results.get(c.id) ?? "",
			});
		}
	}
	return out;
}

/** The first user message of a sub-agent's thread: the brief its parent model wrote. */
export function delegatingPrompt(messages: ReadonlyArray<ChatCompletionMessageParam>): string {
	const first = messages.find((m) => m.role === "user");
	return first ? textOfContent(first.content) : "";
}

export interface RunSources {
	userMessages: UserMessageInput[];
	/** Calls finished so far; `undefined` when they could not be read. */
	priorCalls?: PriorCall[];
	agentExplanation?: string;
	modelPrompts?: ModelPromptInput[];
}

/** The same reviewer, with the context of the run added to every ask that carries none. */
export function withRunContext(inner: ToolReviewer, sources: () => RunSources): ToolReviewer {
	return {
		review(ask, signal) {
			if (ask.context) return inner.review(ask, signal);
			let context;
			try {
				context = buildReviewContext({ ...sources(), reviewedArgs: ask.args });
			} catch {
				// A context that cannot be built never blocks a review: the input says it is missing.
				context = {
					userWords: null,
					requestsKnown: false,
					targets: null,
					agentDid: null,
					modelPrompts: null,
				};
			}
			return inner.review({ ...ask, context }, signal);
		},
	};
}
