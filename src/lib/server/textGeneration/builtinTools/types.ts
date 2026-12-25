import type { ObjectId } from "mongodb";
import type { OpenAiTool } from "#lib/server/mcp/tools.ts";
import type { MessageUpdate } from "#lib/types/MessageUpdate.ts";
import type { ElicitationSink } from "#lib/server/mcp/elicitation.ts";
import type { BridgeCallOutcome, BridgeToolView } from "#lib/server/codeExecution/toolBridge.ts";
import type { FreshToken } from "../utils/freshAuth.ts";

/** A call a code run makes that needs the person's approval, as the card shows it. */
export interface NestedApprovalTarget {
	toolUuid: string;
	/** Grant key: server-qualified for an MCP tool, else the builtin's name. */
	tool: string;
	args: Record<string, unknown>;
	mcp?: { server: string; toolName: string };
}

export type NestedApprovalDecision =
	{ allow: true; forConversation?: boolean } | { allow: false; reason: string };

/**
 * The conversation's tools as code in a sandbox may call them (ADR 0141, code mode). Handed to a
 * builtin by `executeToolCalls`, which owns the turn's tool set, approval state, blocker and
 * guard: a call made here takes the same path a model's call takes, as the same user.
 */
export interface NestedTools {
	/** The tools this turn offers to code (the turn's own set, minus what code may not call). */
	list(): BridgeToolView[];
	call(
		name: string,
		args: Record<string, unknown>,
		options: {
			/** The `execute_code` call the nested one belongs to. */
			parentUuid: string;
			/** Asked when the call needs the person's approval; the run waits for the answer. */
			ask: (target: NestedApprovalTarget) => Promise<NestedApprovalDecision>;
			signal?: AbortSignal;
		}
	): Promise<BridgeCallOutcome>;
}

/** A picture a tool shows the model (look_doc's pages). */
export interface BuiltinToolImage {
	mime: string;
	base64: string;
	/** What it shows, said to the model just before it (for example "slides.pptx, slide 3"). */
	label: string;
}

export type BuiltinToolResult =
	/**
	 * The call finished; `resultText` becomes the tool message the model reads next round. `images` reach the
	 * model in the same round as image content (a user message after the tool messages: a tool message is text).
	 */
	| {
			resultText: string;
			extraUpdates?: MessageUpdate[];
			images?: BuiltinToolImage[];
			imagesOf?: string;
	  }
	/** Model-readable failure; surfaces as a tool error the model can retry on. */
	| { error: string }
	/**
	 * The call parked on user input; the run ends ("awaiting_input") and a later
	 * request resumes it. At most one call may park per round — the round's
	 * summary carries a single flag and the pending record is a scalar, so a
	 * second parked call would be silently lost and its unanswered tool call
	 * rejected by the provider on the next turn.
	 */
	| { awaitingInput: true };

export interface BuiltinToolContext {
	/** uuid of this call's Tool updates, shared with any extraUpdates that reference it. */
	uuid: string;
	/** The conversation this call belongs to. Absent only where the run has no chat context. */
	conversationId?: ObjectId;
	/**
	 * Who the turn belongs to. A tool that parks has to record this: the resume
	 * happens with no request to read an identity from, and must act as the user
	 * who parked rather than as whatever swept it.
	 */
	userId?: ObjectId;
	sessionId?: string;
	/** Provider-issued tool_call id. */
	toolCallId: string;
	/**
	 * How the approval gate cleared this very call: it ran without a card (`policy`: Allow, or the
	 * reviewer on Auto), or the person confirmed it on the card of a code run (`person`). Absent where
	 * no gate judged the call; a tool that only acts on a cleared call then does nothing.
	 */
	cleared?: "policy" | "person";
	/**
	 * The assistant message this run writes into. On a resumed parked call this
	 * is the recorded (parked) message id, never the client's current last one.
	 */
	messageId?: string;
	generationId?: string;
	/** Absent when there is no chat to prompt (no elicitation context for the run). */
	elicitationSink?: ElicitationSink;
	/**
	 * Cancelled when the user aborts the generation. Only matters to a builtin that
	 * does I/O — the first two parked or wrote and returned — but without it a tool
	 * making a 30s network call keeps going long after its result is discarded.
	 */
	abortSignal?: AbortSignal;
	/** Present when the turn can run a code run's calls (code mode): see `NestedTools`. */
	nestedTools?: NestedTools;
	/**
	 * A current gateway token in place of the one the tool was built with, for a run long enough
	 * to outlast it (`utils/freshAuth.ts`). Read through `tokenNow`; absent, keep the held one.
	 */
	freshToken?: FreshToken;
}

/** The page reads one sub-agent run has used, counted over every tool that reads pages. */
export interface PageReads {
	used: number;
}

/**
 * A tool executed in-process instead of on an MCP server. Definitions are
 * static and hand-written — they never go through listing, caching or JSON
 * Schema sanitizing — and dispatch happens before the MCP mapping lookup.
 */
export interface BuiltinTool {
	name: string;
	definition: OpenAiTool;
	/**
	 * The arguments with what the tool would fill in itself, so that the card and the reviewer see
	 * exactly what will be made. Read by the approval gate only.
	 */
	completeArgs?(args: Record<string, unknown>): Record<string, unknown>;
	/**
	 * Settles what the call acts on before the approval gate asks about it, so that what is approved is
	 * what runs, however long the answer takes. An error refuses the call: no card, nothing runs. Read
	 * by the approval gate only, for the tools it asks about.
	 */
	pinTarget?(
		args: Record<string, unknown>,
		ctx: Pick<BuiltinToolContext, "userId" | "sessionId">
	): Promise<{ args: Record<string, unknown> } | { error: string }>;
	/** Static guidance appended to the tool preprompt while the tool is offered. */
	preprompt?: string;
	/** Whether execute may return `{awaitingInput: true}`. See BuiltinToolResult. */
	mayPark?: boolean;
	/** Refusal sent for a second parking-capable call in the same round. */
	parkRefusalMessage?: string;
	execute(args: Record<string, unknown>, ctx: BuiltinToolContext): Promise<BuiltinToolResult>;
	/**
	 * A fresh instance for one sub-agent run, with its own counters and memory; what it allows,
	 * who it acts as and any persistent cache are this one's. Tools without this method are shared
	 * with the turn. `state` is what `runState` returned before the run paused. A tool that reads
	 * pages counts them in `pageReads`, which the run's tools share and which already holds what
	 * was read before the pause.
	 */
	forSubAgent?(state: unknown, pageReads: PageReads): BuiltinTool;
	/**
	 * Whether this call must pass the reviewer first on Auto (ADR 0147). The chat's gate decides that
	 * for its own calls; a sub-agent's loop asks the tool, and refuses the call unless the reviewer
	 * allows it.
	 */
	needsReview?(args: Record<string, unknown>): boolean;
	/** The reviewer allowed this call. A sub-agent's instance runs no call that needs it without this. */
	reviewed?(args: Record<string, unknown>): void;
	/** True once the run has used all this instance allows: it is then no longer offered. */
	usedUp?(): boolean;
	/** What must survive a pause of the run, as plain JSON. */
	runState?(): unknown;
}
