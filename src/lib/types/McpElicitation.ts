import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import type { ObjectId } from "mongodb";
import type { Conversation } from "./Conversation";
import type { Timestamps } from "./Timestamps";

export const MAX_OTHER_CHARS = 200;

/** Normalized from MCP's `PrimitiveSchemaDefinition`, which spells a select box six ways. */
export type ElicitationField =
	| {
			kind: "string";
			name: string;
			title?: string;
			description?: string;
			required: boolean;
			minLength?: number;
			maxLength?: number;
			format?: "email" | "uri" | "date" | "date-time";
			default?: string;
	  }
	| {
			kind: "number";
			name: string;
			title?: string;
			description?: string;
			required: boolean;
			integer: boolean;
			minimum?: number;
			maximum?: number;
			default?: number;
	  }
	| {
			kind: "boolean";
			name: string;
			title?: string;
			description?: string;
			required: boolean;
			default?: boolean;
	  }
	| {
			kind: "select";
			name: string;
			title?: string;
			description?: string;
			required: boolean;
			multiple: boolean;
			options: Array<{
				value: string;
				label: string;
				description?: string;
			}>;
			/** Offers an "Other" choice whose value is typed rather than picked. */
			allowOther?: boolean;
			minItems?: number;
			maxItems?: number;
			default?: string | string[];
	  };

export type ElicitationValue = string | number | boolean | string[];

export type ElicitationAction = "accept" | "decline" | "cancel";

/** `withdrawn` is the server giving up on its own request, which it usually does first. */
export type ElicitationResolution = "user" | "expired" | "aborted" | "withdrawn";

/** Every string here is server-authored, so it is display text and never markup. */
export interface ElicitationRequestPayload {
	elicitationId: string;
	/**
	 * Who is asking. `assistant` is the model's own question, which pins to the composer
	 * rather than sitting in the stream; absent means an MCP server asked.
	 */
	source?: "assistant";
	server: string;
	mode: "form" | "url";
	message: string;
	fields?: ElicitationField[];
	url?: string;
	/**
	 * Present only for a tool-approval prompt (ADR 0075): the dedicated
	 * three-button card renders this instead of the generic form, naming the
	 * tool and unfolding its exact arguments. `mode` stays `"form"` so the
	 * ordinary scope field (once / for the conversation) still validates and
	 * persists through the existing elicitation-answer machinery.
	 */
	toolApproval?: {
		tool: string;
		args: Record<string, unknown>;
		/** `web_fetch` only: a page listed this address as a picture, and it gave something else. */
		notAPicture?: true;
	};
	/**
	 * Set when the asker is a subagent rather than the watched session
	 * itself: the child session id the reply must be forwarded to (the
	 * elicitation id alone is only unique per session), and the child's
	 * title for the card's "Subagent ‹title›" label. Absent for the
	 * session's own asks — the reply then targets the watched session.
	 */
	childSessionId?: string;
	childTitle?: string | null;
	/**
	 * Set when the asker is one of the chat's own helpers (a `delegate` or `research` sub-agent,
	 * ADR 0147): the card names it, since the tool and its arguments alone do not say who wants it.
	 */
	helper?: { kind: "delegate" | "research"; title: string };
	/**
	 * A browser approval's ask (ADR 0116, ADR 0144): the sentence the card shows ("Click 'Pay €120' on
	 * shop.example.com") and, when the runtime could take one, a picture of the element. The card
	 * reads this in place of the tool name and arguments; `toolApproval` is still set, so every
	 * surface that lists approvals keeps working.
	 */
	browse?: BrowseApprovalPayload;
	/** Why the reviewer did not settle this ask (ADR 0107): shown on the card. */
	reviewNote?: string;
	/** The reviewer is still deciding: shown as a quiet status, with no buttons and not counted as waiting on the user. */
	reviewing?: boolean;
	/** The machine's permission class for an agent ask (ADR 0107): the card's risk tags read it. */
	permissionClass?: string;
	/** The machine's read-only stamp on a bash ask; null on the wire is absent. */
	readOnly?: boolean | null;
	/** The call carries the value of this key from this local file (names only, C73): the card says so. */
	secretValue?: { key: string; file: string };
	/** An agent's card from the web's own stream: what it was drawn from, to answer it with
	 * (`/api/v3/agents/approvals`). */
	shown?: string;
}

/** What a browse approval card shows. Server-authored text, never markup. */
export interface BrowseApprovalPayload {
	sentence: string;
	/** The site the action runs on (or leads to). */
	site: string;
	/** The page the action runs on, without its fragment. */
	url?: string;
	/** Why it asks: "submit", "verb", "download", "new-domain", ... */
	reason?: string;
	/** A verification the user is asked to solve in the browser window: the card says Continue. */
	challenge?: boolean;
	/** The card also offers "Allow on this site for this chat" (not for a hard commit). */
	siteScope?: boolean;
	/** The card also offers "Allow again in this task" (the same thing, until the run ends). */
	taskScope?: boolean;
	/** A small picture of the element, when the runtime returned one. */
	screenshot?: { mime: string; base64: string };
}

/** In the database because the pod serving the answer need not be the one waiting on it. */
export interface McpElicitation extends Timestamps {
	_id: ObjectId;
	elicitationId: string;
	conversationId: Conversation["_id"];
	generationId?: string;
	/** Who the ask is for, stored by the browse approver so the inbox reads only the caller's rows. */
	userId?: OwnerKey;
	status: "pending" | "resolved";
	request: ElicitationRequestPayload;
	action?: ElicitationAction;
	content?: Record<string, ElicitationValue>;
	/** Absent for a 2026-era prompt: nothing is waiting, so nothing expires. */
	expiresAt?: Date;
	resolvedAt?: Date;
	/**
	 * A tool approval: when its result (the approved call's output, or the refusal) was applied to
	 * the turn. Resolved is not consumed: until then the round it belongs to is still open.
	 */
	consumedAt?: Date;
	/**
	 * Answered through `/api/v3`: the server carries the turn on, as this session. A web answer of a
	 * question or a connector's form has none, because the page asks for the reply to go on itself.
	 */
	serverResume?: { sessionId?: string; userId?: ObjectId; authTime?: Date };
	/**
	 * The web session that gave the answer, when the server carries the turn on for it: the call and
	 * the rest of the turn are judged by it, not by the session that asked.
	 */
	answeredBy?: { sessionId?: string; authTime?: Date };
	/** Closed because the user stopped the turn: cancelled, never applied. */
	stopped?: boolean;
	pending?: PendingCall;
}

/** Where the parked run picks up. `kind` is absent on rows written before ask existed. */
export type PendingCall = PendingMcpCall | PendingAskCall | PendingToolApprovalCall;

interface PendingCallBase {
	messageId: string;
	toolCallId: string;
	toolUuid: string;
}

/**
 * Re-issues the call against the server. Only a 2026-era prompt parks like this: the
 * server kept no state, so any process can continue it however long afterwards.
 */
export interface PendingMcpCall extends PendingCallBase {
	kind?: "mcp";
	server: string;
	tool: string;
	args: Record<string, unknown>;
	/** Opaque; echoed back byte-exact. */
	requestState?: string;
	/** Which key in the server's `inputRequests` this form answers. */
	inputKey: string;
}

/** Nothing to re-issue: the answer itself is the tool result. */
export interface PendingAskCall extends PendingCallBase {
	kind: "ask";
}

/**
 * A call gated by the global tool-approval policy (ADR 0075:
 * `Settings.toolApprovalPolicy === "manual"`), covering `web_fetch` and every
 * MCP tool. Unlike `PendingAskCall`, the answer is not the result: an
 * accepted prompt re-issues the call itself (see `resumeElicitation.ts`),
 * because a click should not cost the model a second round trip.
 */
export interface PendingToolApprovalCall extends PendingCallBase {
	kind: "tool-approval";
	/** Grant key: server-qualified (`"server:tool"`) for MCP, else the builtin name (`"web_fetch"`). */
	tool: string;
	/** Unfolded call arguments, shown on the approval card and replayed on accept. */
	args: Record<string, unknown>;
	/** Present for an MCP call; absent for the `web_fetch` builtin. */
	mcp?: { server: string; toolName: string };
	/**
	 * Other gated calls queued behind this one in the same round (ADR 0075:
	 * "several calls are approved one at a time" rather than the second
	 * being refused outright). Popped one at a time as each prompt resolves.
	 */
	queue: QueuedApprovalCall[];
	/**
	 * Set when the call is a sub-agent's (ADR 0147): the run that is paused on it. An answer does not
	 * run the call here; it records the decision on that run, which carries on when the turn resumes.
	 * `toolUuid` and `toolCallId` are then the parent's `delegate` or `research` call.
	 */
	subAgent?: SubAgentAsk;
	/**
	 * Set when the call is one a code run makes through its `tools` module (ADR 0141): the run is
	 * live in a sandbox, waiting for this answer, and the turn is not parked on it. An answer is
	 * recorded here and read by the waiting run; nothing is resumed, and the deny-timeout sweep
	 * leaves the prompt to the run, which ends it at its own limit.
	 */
	codeRun?: { executionId: string };
	/** Who the turn belongs to, so the deny-timeout sweep can resume with no request to read an identity from. */
	userId?: ObjectId;
	sessionId?: string;
	/** Set when a turn held to a sign-in asked: when that sign-in was made (`code/stepUp.ts`). */
	authTime?: Date;
}

/** The helper a paused tool call belongs to. */
export interface SubAgentAsk {
	runId: string;
	kind: "delegate" | "research";
	title: string;
}

/** One call waiting behind the currently-shown tool-approval prompt. */
export interface QueuedApprovalCall {
	toolUuid: string;
	toolCallId: string;
	tool: string;
	args: Record<string, unknown>;
	mcp?: { server: string; toolName: string };
	/** A paused sub-agent's call (ADR 0147), when the queued call is one. */
	subAgent?: SubAgentAsk;
}
