/**
 * The one agent loop (ADR 0164). It owns the thread and the round counter, the order of a round,
 * the repairs' retry counters, the model call's backoff, running the calls, and the last call
 * without tools. What differs between kinds of run is the policy (`types.ts`).
 *
 * A round is: the kept round of a resumed run, or else: abort check, steering messages, limits,
 * nudges, model call, usage, repairs, then the calls or the end.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { executeToolCalls, type ToolExecutionEvent } from "../mcp/toolInvocation";
import { withUpstreamRetry } from "../utils/upstreamRetry";
import type { ModelReader, ModelReply } from "./modelCall";
import type { AgentLoopPolicy, Ending, ExecuteCalls, RunState, Yielding } from "./types";

async function* unwrap<U, T>(value: Yielding<U, T>): AsyncGenerator<U, T> {
	if (typeof value === "object" && value !== null && Symbol.asyncIterator in value) {
		return yield* value as AsyncGenerator<U, T>;
	}
	return (await value) as T;
}

export async function* runAgentLoop<U, R, K>(
	policy: AgentLoopPolicy<U, R, K>
): AsyncGenerator<U, R> {
	const { budgets, model, thread } = policy;
	const resume = policy.resume;
	const nudged = new Set(resume?.nudged);
	const repairCounts = new Map(resume?.repairs);
	const state = {
		round: resume?.round ?? 0,
		lastTokens: resume?.lastTokens ?? 0,
		spentTokens: resume?.spentTokens ?? 0,
		roundsWithCalls: 0,
		nudged,
		repairs: repairCounts,
	} satisfies RunState;
	// Replaced, never changed in place: a policy may keep a slice of it.
	let messages: ChatCompletionMessageParam[] = thread.initial;
	const append = (...added: ChatCompletionMessageParam[]) => {
		messages = [...messages, ...added];
	};
	const save = async () => {
		await thread.save?.(messages);
	};

	// A throttle or a brief router outage mid-run must not discard the rounds already spent; the
	// run is minutes long anyway, so it absorbs the backoff itself.
	const openModel = (withTools: boolean, round: number, signal: AbortSignal | undefined) =>
		withUpstreamRetry(() => model.open({ messages, withTools, signal }), {
			signal,
			onBackoff: (attempt, delayMs, err) => model.onBackoff({ attempt, delayMs, err, round }),
		});

	const endWithoutTools = async function* (end: Ending<U, R>): AsyncGenerator<U, R> {
		end.announce?.(state);
		append({ role: "user", content: end.instruction });
		let reply: ModelReply;
		try {
			// The `last` signal: a run that ran out of time or budget still owes its answer.
			const round = budgets.rounds?.max ?? state.round;
			const read = await openModel(false, round, model.signal("last"));
			reply = yield* unwrap(read());
		} catch (error) {
			return yield* unwrap(end.unanswered({ error }));
		}
		const text = reply.content ?? "";
		const usable = end.usable ? end.usable(text) : text.length > 0;
		return yield* unwrap(usable ? end.answered(text) : end.unanswered());
	};

	const execute: ExecuteCalls<U, R> = async function* (params, watch) {
		let summary: Extract<ToolExecutionEvent, { type: "complete" }>["summary"] | undefined;
		for await (const event of executeToolCalls(params)) {
			if (event.type === "complete") summary = event.summary;
			if (!watch) continue;
			const ended = yield* watch(event);
			if (ended) return { summary, ended };
		}
		return { summary };
	};

	await save();
	policy.started?.();

	let kept: { round: K } | undefined = resume ? { round: resume.kept } : undefined;
	for (; !budgets.rounds || state.round < budgets.rounds.max; state.round += 1) {
		let round: K;
		let calls: ModelReply["toolCalls"] = [];
		if (kept) {
			round = kept.round;
			kept = undefined;
		} else {
			const stopped = policy.abort.stopped();
			if (stopped !== undefined) return stopped;

			const steering = (await thread.steering?.()) ?? [];
			if (steering.length > 0) {
				append(...steering.map((content) => ({ role: "user" as const, content })));
				await save();
			}

			const limit = budgets.limits.find((candidate) => candidate.reached(state));
			if (limit) return yield* endWithoutTools(limit.end);
			for (const nudge of budgets.nudges) {
				if (nudged.has(nudge.name) || !nudge.due(state)) continue;
				nudged.add(nudge.name);
				nudge.log?.(state);
				append({ role: "user", content: nudge.message });
			}

			// Only sending the request is caught here: trouble while reading the reply is thrown.
			let read: ModelReader<U>;
			try {
				read = await openModel(true, state.round, model.signal("round"));
			} catch (err) {
				const failure = model.failed(err, state);
				if ("result" in failure) return failure.result;
				return yield* endWithoutTools(failure.end);
			}
			const reply = yield* unwrap(read());
			const afterReply = policy.abort.afterReply?.();
			if (afterReply !== undefined) return afterReply;

			state.lastTokens = policy.accounting.tokens(reply, messages);
			// Every request re-sends the context, so the sum of what each one cost is what the run
			// is billed for.
			state.spentTokens += state.lastTokens;

			calls = reply.toolCalls;
			const exhausted = new Set<string>();
			let retry = false;
			for (const repair of policy.repairs) {
				const verdict = repair.detect({ reply, state, exhausted });
				if (verdict.kind === "none") continue;
				if (verdict.kind === "finish") {
					calls = [];
					break;
				}
				if (verdict.kind === "answerWithoutTools") return yield* endWithoutTools(verdict.end);
				const attempts = repairCounts.get(repair.name) ?? 0;
				if (repair.max !== undefined && attempts >= repair.max) {
					exhausted.add(repair.name);
					if (repair.discardsCallsWhenExhausted) calls = [];
					continue;
				}
				repairCounts.set(repair.name, attempts + 1);
				verdict.log?.(attempts + 1);
				if (verdict.kind === "calls") {
					calls = verdict.calls;
				} else {
					append(...verdict.append);
					retry = true;
				}
				break;
			}
			if (retry) continue;
			if (calls.length === 0) return yield* unwrap(policy.finish(reply, state, exhausted));

			append(model.assistantMessage(reply, calls));
			round = yield* unwrap(policy.calls.open({ reply, calls, thread: messages, state }));
		}

		const settled = yield* unwrap(
			policy.calls.settle({ kept: round, thread: messages, state, execute })
		);
		if ("ended" in settled) return settled.ended;
		append(...settled.messages);
		state.roundsWithCalls += 1;
		policy.calls.finished?.(
			calls.map((call) => ({
				id: call.id,
				name: call.function.name,
				arguments: call.function.arguments,
			})),
			settled.messages
		);

		for (const nudge of budgets.roundNudges) {
			const input = { kept: round, state };
			if (nudged.has(nudge.name) || !nudge.due(input)) continue;
			nudged.add(nudge.name);
			nudge.log?.(input);
			append({ role: "user", content: nudge.message });
		}
		await save();
	}

	// The loop only gets here when a round cap is set.
	if (!budgets.rounds) throw new Error("agent loop: left without a round cap");
	return yield* endWithoutTools(budgets.rounds.end);
}
