/** The model call as the engine sees it. The non-streaming call now; the streaming one follows. */
import type { OpenAI } from "openai";
import type {
	ChatCompletionCreateParamsNonStreaming,
	ChatCompletionMessageFunctionToolCall,
} from "openai/resources/chat/completions";
import { readCallReport, type CallReport } from "#lib/server/turnStats.ts";
import { functionToolCalls } from "../mcp/toolArgs";
import type { Yielding } from "./types";

export interface ModelReply {
	content?: string | null;
	toolCalls: ChatCompletionMessageFunctionToolCall[];
	finishReason?: string | null;
	/** What the provider says the request and reply came to, when it says. */
	totalTokens?: number;
}

/** Reads a request that was sent; a streaming one yields as it goes. */
export type ModelReader<U> = () => Yielding<U, ModelReply>;

export async function sendNonStreaming(
	openai: OpenAI,
	request: ChatCompletionCreateParamsNonStreaming,
	options: Parameters<OpenAI["chat"]["completions"]["create"]>[1],
	reportUsage?: (report: CallReport) => void
): Promise<ModelReader<never>> {
	const response = await openai.chat.completions.create(request, options);
	// Counted with the request, so a report that fails is handled as the request failing is.
	reportUsage?.(readCallReport(response));
	return () => {
		const choice = response.choices[0];
		return {
			content: choice?.message?.content,
			toolCalls: functionToolCalls(choice?.message?.tool_calls),
			finishReason: choice?.finish_reason,
			totalTokens: response.usage?.total_tokens,
		};
	};
}
