/**
 * What the turn-details overlay shows for one assistant answer, kept on the
 * message (`Message.stats`) so a reload shows it again. Every field is
 * optional: a gateway or model that reports no usage leaves a gap, and the
 * overlay prints "—" for a gap.
 */

/** How the gateway handled a hidden value. */
export type RedactionMode = "restore" | "hide" | "block";

export type RedactionRule = {
	id?: string;
	name?: string;
	/** Who set the rule up: an administrator, or the user in their own settings. */
	owner?: "admin" | "user";
};

/** One kind of value that was hidden, summed over every call of the turn. */
export type RedactionEntity = {
	/** A Presidio entity (PERSON, IBAN_CODE...) or a custom pattern's name. */
	type: string;
	count: number;
	/** The gateway's own word for the mode; see `redactionModeOf`. */
	mode?: string;
	rule?: RedactionRule;
	/** Where the value came from: "user", "tool"... */
	sources: string[];
};

/** A hidden value, only stored when the user's "Show hidden values" was on. */
export type RedactionValue = {
	type: string;
	original: string;
	placeholder?: string;
};

export type TurnRedaction = {
	applied: boolean;
	blocked: boolean;
	entities: RedactionEntity[];
	/** Never exported, never shared (`stripRedactionValues`). */
	values?: RedactionValue[];
};

export type TurnStats = {
	/** The model's display name, as the user saw it in the picker. */
	model?: string;
	/** Every prompt token of the turn, the cached ones included. */
	inputTokens?: number;
	/** The part of `inputTokens` the provider served from its prompt cache; old messages have none. */
	cachedInputTokens?: number;
	outputTokens?: number;
	reasoningTokens?: number;
	/**
	 * Input plus output tokens of the turn's last main-model call, as the provider reported them:
	 * how full the context window was at the end. Absent when not reported, when the history was
	 * flattened, when the turn ended on a request without tools, and outside the tool flow.
	 */
	contextTokens?: number;
	/**
	 * `inputTokens`, `outputTokens` and `reasoningTokens` above are totals: the
	 * main model plus the sub-agents (browse, delegates). These are the
	 * sub-agents' share, present only when a sub-agent made a model call.
	 */
	subAgentCalls?: number;
	subAgentInputTokens?: number;
	subAgentOutputTokens?: number;
	subAgentReasoningTokens?: number;
	/** Milliseconds from sending the request to the first token. */
	firstTokenMs?: number;
	/** Output tokens per second, from the first token to the end. */
	tokensPerSecond?: number;
	/**
	 * What the turn cost. Either as the gateway wrote it in the stream
	 * ("0.0042 USD", never parsed), or a plain decimal ("0.0042") read later
	 * from the gateway's usage by tag, with its currency in `costCurrency`.
	 */
	cost?: string;
	/**
	 * Where `cost` came from. "gateway": the gateway's settled total for the turn's tag, which
	 * includes every call (sub-agents too). Absent: the sum of what the stream reported, which is
	 * provisional until the settled one is read.
	 */
	costSource?: "gateway";
	/** The ISO currency of `cost` when it is a plain decimal. */
	costCurrency?: string;
	/** Epoch milliseconds when the turn started. */
	at?: number;
	/**
	 * Set when the turn's tool phase ended at a limit: its rounds, its time, its tokens or a full
	 * context window.
	 */
	stoppedAt?: "rounds" | "time" | "tokens" | "context";
	/** Present only when the gateway ran redaction for this turn. */
	redaction?: TurnRedaction;
};
