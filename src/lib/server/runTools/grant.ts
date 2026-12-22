import type { RunKind } from "#lib/server/approval/decide.ts";
import { NESTED_EXCLUDED_TOOLS } from "#lib/server/codeExecution/nestedPolicy.ts";
import type { RunLimits } from "./budget.ts";

/**
 * What a run may call, fixed when the run starts (ADR 0166, Decision 2). It widens nothing: the tool
 * set is what the run is offered today, and the exclusions are the ones the run kind already has.
 */
export interface RunGrant {
	/** Whose run it is. Calls are made as this user and nobody else. */
	userId?: string;
	/** The conversation, or the agent session, the run belongs to. */
	conversationId?: string;
	sessionId?: string;
	/**
	 * The run kind this run is. `decide()` (ADR 0154) is not asked with this value: the kind comes
	 * from `executeToolCalls`, which makes the decision on the existing invocation path. The grant
	 * records it for the run's description, and the server does not decide twice: it refuses what the
	 * grant does not cover and hands the rest on.
	 */
	runKind: RunKind;
	/**
	 * The tools the run is offered. Absent: the source's own listing is the offer, read at each call
	 * (code mode: the turn's tool set, which a connector loaded mid-turn joins, as today).
	 */
	offered?: ReadonlySet<string>;
	/** Tools the run may not call whatever it is offered (ADR 0141 item 8 for a code run). */
	excluded: ReadonlySet<string>;
	limits: RunLimits;
	/** What a refused call is told. The default is the one a code run has always been given. */
	refusal?: (name: string) => string;
}

/** What a refused call is told when its grant says nothing else. */
export const defaultRefusal = (name: string): string =>
	`${name} is not a tool this run is offered.`;

export const codeRunRefusal = (name: string): string =>
	`${name} is not a tool this turn offers to code. Call tools.list() for the ones it does.`;

/** The grant of a code run (ADR 0141): the nested policy's exclusions and the run's default limits. */
export function codeRunGrant(
	who: { userId?: string; conversationId?: string; sessionId?: string },
	limits: RunLimits = {}
): RunGrant {
	return {
		...who,
		runKind: "nestedCode",
		excluded: NESTED_EXCLUDED_TOOLS,
		limits,
		refusal: codeRunRefusal,
	};
}

/** Who a run of the in-process loops is for. */
interface RunOwner {
	userId?: string;
	conversationId?: string;
	sessionId?: string;
}

/**
 * The grant of a chat turn: the turn's own listing is the offer, read at each call (connectors join
 * mid-turn, and an unknown tool keeps the invocation path's own error text), and nothing is excluded.
 */
export function turnGrant({ unattended, ...who }: RunOwner & { unattended?: boolean }): RunGrant {
	return {
		...who,
		runKind: unattended ? "scheduled" : "interactive",
		excluded: new Set(),
		limits: {},
	};
}

/** The grant of a sub-agent's run. `offered` is the live set of its tools: `load_tools` adds to it. */
export function subAgentGrant(
	who: RunOwner & { runKind: "subAgent" | "scheduled" },
	offered: ReadonlySet<string>,
	label: string
): RunGrant {
	return {
		...who,
		offered,
		excluded: new Set(),
		limits: {},
		refusal: (name) => `Tool '${name}' not available for ${label}.`,
	};
}

/** Whether the grant covers a tool by name (the offer itself may still be narrower: see `offered`). */
export function grantCovers(grant: RunGrant, name: string): boolean {
	if (grant.excluded.has(name)) return false;
	return grant.offered ? grant.offered.has(name) : true;
}
