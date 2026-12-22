/**
 * The run's tools as the agent loops reach them (ADR 0166 step 3): in process, with the grant. There
 * is no JSON-RPC, no token and no serialisation, and the invocation path is given the loop's own
 * params object, so its live sets and shared objects stay shared.
 *
 * An in-process run has no call, byte or waiting budget, as before: the loops' own limits are what
 * bound a turn or a sub-agent, and `budget.ts` wraps only the transports of `server.ts`.
 *
 * The grant does not decide approvals: `decide()` is asked where it always was, inside
 * `executeToolCalls` and the sub-agent's guard.
 */
import {
	executeToolCalls,
	type ExecuteToolCallsParams,
	type ToolExecutionEvent,
} from "../textGeneration/mcp/toolInvocation";
import { defaultRefusal, grantCovers, type RunGrant } from "./grant.ts";

export interface LoopTools {
	readonly grant: RunGrant;
	/** Read at each call: a live `offered` set covers what has joined it since. */
	covers(name: string): boolean;
	/** What a call the grant does not cover is told. */
	refusal(name: string): string;
	/**
	 * Run calls: the grant first, then `executeToolCalls`. A call the grant does not cover never
	 * reaches the invocation path; its tool message is an error that says the refusal, ahead of the
	 * others.
	 */
	run(params: ExecuteToolCallsParams): AsyncGenerator<ToolExecutionEvent>;
}

export function createLoopTools({ grant }: { grant: RunGrant }): LoopTools {
	const covers = (name: string) => grantCovers(grant, name);
	const refusal = grant.refusal ?? defaultRefusal;
	return {
		grant,
		covers,
		refusal,
		async *run(params) {
			const refused = params.calls.filter((call) => !covers(call.name));
			if (refused.length === 0) {
				yield* executeToolCalls(params);
				return;
			}
			const messages = refused.map((call) => ({
				role: "tool" as const,
				tool_call_id: call.id,
				content: `Error: ${refusal(call.name)}`,
			}));
			const calls = params.calls.filter((call) => covers(call.name));
			if (calls.length === 0) {
				yield { type: "complete", summary: { toolMessages: messages, toolRuns: [] } };
				return;
			}
			for await (const event of executeToolCalls({ ...params, calls })) {
				yield event.type === "complete"
					? {
							...event,
							summary: {
								...event.summary,
								toolMessages: [...messages, ...(event.summary.toolMessages ?? [])],
							},
						}
					: event;
			}
		},
	};
}
