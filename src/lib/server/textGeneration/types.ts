import type { ReasoningEffort as Effort } from "#lib/utils/reasoningEfforts.ts";
import type { ProcessedModel } from "../models";
import type { Endpoint } from "../endpoints/endpoints";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message } from "#lib/types/Message.ts";

export interface TextGenerationContext {
	model: ProcessedModel;
	endpoint: Endpoint;
	conv: Conversation;
	messages: Message[];
	promptedAt: Date;
	ip: string;
	username?: string;
	/** Per-model user override for multimodal; wins over the model's advertised flag in both directions */
	forceMultimodal?: boolean;
	/** Per-model user override for tool calling; wins over the model's advertised flag in both directions */
	forceTools?: boolean;
	/** Optional thinking-effort override forwarded as `reasoning_effort` to OpenAI-compatible endpoints */
	reasoningEffort?: Effort;
	/** Per-model user override for reasoning; wins over the model's supportsReasoning flag in both directions */
	reasoningOverride?: boolean;
	/** Per-model user override for artifacts; wins over the model's supportsArtifacts flag in both directions */
	artifactsOverride?: boolean;
	locals: App.Locals | undefined;
	abortController: AbortController;
	/** Where the turn's sub-agents say they are working; its clocks do not count that time. */
	subAgentTime?: import("#lib/server/generation/subAgentTime.ts").SubAgentTime;
	/** Also identifies the audience for an MCP elicitation raised mid tool call. */
	generationId?: string;
	/** The assistant message this run writes into; a durable prompt resumes against it. */
	messageId?: string;
	/** What the client that sent the turn can run (ADR 0169, section 9); absent: nothing. */
	clientAbilities?: string[];
}
