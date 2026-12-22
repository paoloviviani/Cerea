/**
 * What a tool call comes to for the run that made it (ADR 0166). This is the shape the existing
 * invocation path (`executeToolCalls`) already answers a nested call with; the run tool server turns
 * it into an MCP result (`codec.ts`) and back.
 */

export type RunToolFailureKind = "unavailable" | "refused" | "declined" | "limit" | "failed";

export interface RunToolView {
	name: string;
	description?: string;
	parameters?: unknown;
}

/** What a call answers: the tool's structured content or its text, or why there is none. */
export type RunToolOutcome =
	| { ok: true; text: string; structured?: unknown }
	| { ok: false; kind: RunToolFailureKind; error: string };

/**
 * A run's own end of the existing tool-call path: what the run is offered and how a call is made.
 * For a code run this is `NestedTools` of `executeToolCalls`, bound to the run's approval waiter.
 * The server wraps it; it is never handed to the run itself.
 */
export interface RunToolSource {
	list(signal: AbortSignal): Promise<RunToolView[]>;
	call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<RunToolOutcome>;
}
