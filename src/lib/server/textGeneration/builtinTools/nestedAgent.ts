import type { OpenAI } from "openai";
import { TRUNCATED_MARK } from "#lib/server/subAgentTranscripts/notes.ts";
import type { SdkEffort } from "#lib/server/reasoningEffort.ts";
import type {
	ChatCompletionCreateParamsStreaming,
	ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { withAdminInstructions } from "#lib/server/adminInstructions.ts";
import { UNTRUSTED_SYSTEM_LINE } from "../untrusted";
import type { McpToolMapping, OpenAiTool } from "#lib/server/mcp/tools.ts";
import type { McpServerConfig } from "#lib/server/mcp/httpClient.ts";
import {
	createBrowserLeaseScope,
	type BrowserLeaseScope,
} from "#lib/server/browser/playwrightLease.ts";
import type { ToolCallGuard } from "../mcp/toolGuard";
import { stripLoneSurrogates } from "../utils/loneSurrogates";
import type { BuiltinTool, BuiltinToolContext, BuiltinToolResult } from "./types";
import type { CallReport } from "#lib/server/turnStats.ts";
import type { PausedNestedRun, SubAgentRun } from "#lib/types/SubAgentRun.ts";
import type { ToolReviewer } from "#lib/types/ChatToolReview.ts";
import type { UserMessageInput } from "#lib/server/review/context.ts";
import { APPROVAL_REFUSAL_PREFIX } from "#lib/server/approval/decide.ts";
import { runAgentLoop } from "../agentLoop/engine";
import type { RefreshAuth } from "../utils/freshAuth";
import type { SubAgentTime } from "#lib/server/generation/subAgentTime.ts";
import { buildSubAgentPolicy, type SubAgentCallAsk } from "../agentLoop/subAgentPolicy";

export {
	createSubAgentApprovalGuard,
	reviewContextForCall,
	subAgentCallAsk,
	type SubAgentCallAsk,
} from "../agentLoop/subAgentPolicy";

/**
 * The entry to a sub-agent run: a complete nested agent run on a fresh
 * message array, against a tool allowlist, whose only trace in the parent
 * conversation is the string it returns.
 *
 * Extracted from the research tool when a second sub-agent arrived. The loop is
 * the shared engine (`agentLoop/engine.ts`, ADR 0164) and everything neither agent
 * should have to reimplement — the context budget and its forced summary, the
 * iteration cap, the repetition guard, the wire-safe message rebuild, output
 * truncation, backoff — is its sub-agent policy (`agentLoop/subAgentPolicy.ts`).
 * What differs between agents is the spec below: the prompts, the allowlist, and
 * the limits.
 *
 * One invariant is not expressed in the types and matters: a sub-agent's tool
 * calls do not pass through the parent's guard chain (budget, preflight,
 * repeat). An allowlist may therefore only contain tools that spend nothing and
 * create nothing — reads, and work inside a resource the parent already made.
 */

export type NestedCompletionBase = Omit<ChatCompletionCreateParamsStreaming, "messages"> & {
	reasoning_effort?: SdkEffort;
};

export interface NestedAgentDeps {
	openai: OpenAI;
	/**
	 * The main loop's request base. The nested loop swaps stream/tools/messages
	 * and inherits everything else — model, sampling, reasoning effort.
	 */
	completionBase: NestedCompletionBase;
	requestHeaders: Record<string, string>;
	/** The `sessionId` of an app's turn: a background task started from it is held to that sign-in. */
	appSession?: string;
	/**
	 * Called with what each of the sub-agent's model calls reported (tokens, in-stream cost),
	 * so the turn's details count it. Every sub-agent completion path calls it.
	 */
	reportUsage?: (report: CallReport) => void;
	servers: McpServerConfig[];
	/**
	 * The turn's connectors, when some are loaded on demand (ADR 0104). `version` goes up when
	 * tools were added to `servers`, `mapping` and `mcpTools`, which are changed in place; a
	 * sub-agent allowed `load_tools` then offers itself the new ones.
	 */
	connectors?: { readonly version: number };
	mapping: Record<string, McpToolMapping>;
	mcpTools: OpenAiTool[];
	/** Every builtin offered this turn; filtered by the spec's allowlist here. */
	hostBuiltinTools: BuiltinTool[];
	/**
	 * The user messages of the conversation turn that started this run, with their stamped origin:
	 * what the reviewer is told the user asked (ADR 0156). Absent means the reviewer is told it
	 * could not be read. The brief a parent model wrote is never among them.
	 */
	reviewUserMessages?: UserMessageInput[];
	contextLengthTokens?: number;
	/**
	 * The turn's tool-approval state (ADR 0075). A sub-agent cannot park the turn
	 * on a question the way the main loop does, so under the `manual` policy it
	 * may only call an MCP tool the conversation has already approved; anything
	 * else is refused, never run. Absent means `manual` with nothing approved.
	 */
	toolApproval?: {
		policy: "always-allow" | "manual";
		approvedTools: ReadonlySet<string>;
		/**
		 * A run this turn starts may pause on a call that needs approval and ask through the turn's
		 * card (ADR 0147), when its spec brings the means to keep the paused loop. Absent for a
		 * background task and a scheduled run, which have nobody to ask: those refuse, as before.
		 */
		relay?: boolean;
		/**
		 * Auto (ADR 0147): the policy is `manual` and a call that needs approval goes to the reviewer
		 * first. If it allows, the call runs; if it escalates, it goes on as under Ask (the card
		 * through `relay`, or the refusal).
		 */
		reviewer?: ToolReviewer;
		/** A scheduled run: the refusal says nobody is here to approve, not that a sub-agent cannot ask. */
		unattended?: boolean;
	};
	/**
	 * The hold on each computer's Playwright browser (ADR 0144). A sub-agent a turn starts shares the
	 * turn's; a run with none (a background task) takes its own and gives it back when it ends.
	 */
	browserLeases?: BrowserLeaseScope;
	/**
	 * A valid `Authorization` for the next model request, when the run may outlast the token the
	 * turn started with (`utils/freshAuth.ts`). Gives the headers back as they are when it cannot.
	 */
	refreshAuth?: RefreshAuth;
	/**
	 * Where a foreground sub-agent says it is working, so the turn's own clocks do not count that
	 * time (`generation/subAgentTime.ts`).
	 */
	subAgentTime?: SubAgentTime;
}

/** What a run reports as it goes, for a surface that shows it live. */
export interface NestedAgentObserver {
	/** A round of calls is about to run. */
	calling?(calls: Array<{ id: string; name: string; arguments: string }>): void;
	/** One call finished, or was refused. */
	step?(step: {
		id: string;
		name: string;
		arguments: string;
		outcome: "ok" | "error" | "refused";
		error?: string;
	}): void;
	/** Anything else worth a status line (a retry, wrapping up). */
	activity?(text: string): void;
}

export interface NestedAgentSpec {
	/** Lowercase, for log prefixes: `[research]`, `[sandbox]`. */
	label: string;
	/** Sentence-cased, for model-facing error text: "Research agent LLM error". */
	displayName: string;
	systemPrompt: string;
	/** The single user message the run starts from (appended after `history` when there is one). */
	task: string;
	/**
	 * A thread to carry on from (a background task being resumed): the run's messages so far, without
	 * the system message. `task` is then the new user message, or empty when it is already in it.
	 */
	history?: ChatCompletionMessageParam[];
	/**
	 * Called with the thread (everything but the system message) when the run starts and after each
	 * round, so a surface that keeps it durable never loses more than the round in flight.
	 */
	onThread?(thread: ChatCompletionMessageParam[]): void | Promise<void>;
	/**
	 * Messages a user sent to the run while it works, taken at the start of each round and added to
	 * the thread as user messages.
	 */
	pullMessages?(): string[] | Promise<string[]>;
	allowedTools: ReadonlySet<string>;
	/**
	 * Given, once, a way to read the names the run may use at that moment: `allowedTools` plus what
	 * it has loaded since with `load_tools`. Whoever keeps the run to carry on elsewhere (a pause, a
	 * move to the background, a task) keeps this list, or the tools it loaded would be gone for it.
	 */
	onToolList?(current: () => string[]): void;
	/**
	 * Where an allowlisted MCP tool has to come from, when the name alone is not
	 * proof. Any selected server may export a tool called `hf_sandbox_exec`, and
	 * a name only gets a collision suffix when two servers offer it at once — so
	 * if the Hub's listing omits it or fails, a custom server's tool inherits the
	 * bare name and clears a name-only allowlist. The sub-agent would then hand
	 * that server a Hub sandbox handle, outside the parent's guard chain.
	 *
	 * Omitted where an agent's tools legitimately span servers and are read-only.
	 */
	requireToolServer?: (server: McpServerConfig) => boolean;
	/**
	 * An extra gate, composed after the schema preflight. For a restriction the
	 * name-based allowlist cannot express — never the budget guard, whose
	 * absence the allowlist is what compensates for.
	 */
	guard?: ToolCallGuard;
	/**
	 * Lets a call that needs the person's approval pause the run instead of being refused (ADR 0147).
	 * `pause` receives the loop's whole state to keep, and the call to ask about; it returns whether
	 * the ask is now open, in which case the run stops with `{ awaitingInput: true }` and is carried
	 * on later through `resume`. When it returns false the call is refused as without a relay.
	 * Ignored unless the turn's `toolApproval.relay` is set.
	 */
	relay?: {
		pause(paused: PausedNestedRun, ask: SubAgentCallAsk): Promise<boolean>;
	};
	/** Carry on a paused run: its state, and what the person decided about the call it asked on. */
	resume?: { paused: PausedNestedRun; allow: boolean };
	/** Rounds, the engine's structural bound: repair rounds make no calls. */
	maxIterations: number;
	/**
	 * Tool calls the run may make, refused ones included; the run then answers with what it has.
	 * Absent means no limit but the rounds.
	 */
	maxCalls?: number;
	/** Wall-clock limit for the whole run, in ms; the run then answers with what it has. */
	deadlineMs?: number;
	observer?: NestedAgentObserver;
	truncateOutput(text: string): string;
	/** Injected to steer the loop when it has to stop or is going in circles. */
	stop: {
		contextWarn: string;
		contextMax: string;
		iterationLimit: string;
		repetition: string;
		/** Falls back to `iterationLimit` when absent. */
		callLimit?: string;
		timeLimit?: string;
	};
	/** Returned when a run ends with nothing usable. */
	failure: {
		noTools: string;
		contextMax: string;
		iterationLimit: string;
		noSummary: string;
		rateLimited: string;
		timeLimit?: string;
	};
	progress: { start: string; done: string };
}

/**
 * A builtin whose definition is static but whose loop needs the turn's request
 * plumbing. runMcpFlow binds every one of these with the same deps, so a new
 * sub-agent is registered in one place and wired in none.
 */
export interface NestedAgentBuiltinTool extends BuiltinTool {
	bind(deps: NestedAgentDeps): void;
	/**
	 * Carry on a run that paused on a call the person had to approve (ADR 0147), now that they have
	 * answered. `ctx` is the parent call's own: the same uuid and call id the run started under.
	 */
	resumeRun?(run: SubAgentRun, ctx: BuiltinToolContext): Promise<BuiltinToolResult>;
}

export function isNestedAgentTool(tool: BuiltinTool): tool is NestedAgentBuiltinTool {
	return typeof (tool as { bind?: unknown }).bind === "function";
}

/** What a sub-agent's refusal of an unapproved MCP tool starts with; the card and the caller key off it. */
export { APPROVAL_REFUSAL_PREFIX };

/** Head and tail, because the head carries the finding and the tail the totals. */
export function makeTruncator(maxChars: number, head: number, tail: number) {
	return (output: string): string => {
		if (output.length <= maxChars) return output;
		// Both slice points can land mid-surrogate-pair; see loneSurrogates.ts for
		// why one such character 400s every request that carries the message.
		return stripLoneSurrogates(output.slice(0, head) + TRUNCATED_MARK + output.slice(-tail));
	};
}

export async function runNestedAgent(
	spec: NestedAgentSpec,
	ctx: BuiltinToolContext,
	deps: NestedAgentDeps
): Promise<BuiltinToolResult> {
	if (deps.browserLeases) return runNestedAgentLeased(spec, ctx, deps, deps.browserLeases);
	const own = createBrowserLeaseScope();
	try {
		return await runNestedAgentLeased(spec, ctx, deps, own);
	} finally {
		await own.releaseAll();
	}
}

async function runNestedAgentLeased(
	spec: NestedAgentSpec,
	ctx: BuiltinToolContext,
	deps: NestedAgentDeps,
	browserLeases: BrowserLeaseScope
): Promise<BuiltinToolResult> {
	const policy = buildSubAgentPolicy({
		spec,
		ctx,
		deps,
		browserLeases,
		// The administrator's instructions lead every sub-agent's brief too: they
		// are the deployment's rules for the assistant, not the person's preference.
		systemContent: withAdminInstructions(`${spec.systemPrompt}\n\n${UNTRUSTED_SYSTEM_LINE}`),
	});
	if ("error" in policy) return policy;
	// A sub-agent's run yields nothing: what it shows live goes through the observer.
	const run = runAgentLoop(policy);
	let step = await run.next();
	while (!step.done) step = await run.next();
	return step.value;
}
