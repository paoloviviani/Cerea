import { endOnUserTurn } from "#lib/server/textGeneration/utils/endOnUserTurn.ts";
import { gatewayFetch } from "#lib/server/gatewayFetch.ts";
import { z } from "zod";
import { openAICompletionToTextGenerationStream } from "./openAICompletionToTextGenerationStream";
import {
	openAIChatToTextGenerationSingle,
	openAIChatToTextGenerationStream,
} from "./openAIChatToTextGenerationStream";
import type { CompletionCreateParamsStreaming } from "openai/resources/completions";
import type {
	ChatCompletionCreateParamsNonStreaming,
	ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat/completions";
import { buildPrompt } from "#lib/buildPrompt.ts";
import { billToHeader } from "#lib/server/billTo.ts";
import { redactionRequestHeaders } from "#lib/server/turnStats.ts";
import { turnTagHeader } from "#lib/server/turnCost.ts";
import { sessionHeader } from "#lib/server/sessionHeader.ts";
import type { Endpoint } from "../endpoints";
import type OpenAI from "openai";
import {
	DEFAULT_IMAGE_PROCESSOR_OPTIONS,
	createImageProcessorOptionsValidator,
	historyImageOptions,
	imageProcessorOptionsFor,
	makeImageProcessor,
} from "../images";
import { prepareMessagesWithFiles } from "#lib/server/textGeneration/utils/prepareFiles.ts";
import { withoutContentLength } from "#lib/server/undiciCompat.ts";
import { guardReasoningEffort, type SdkEffort } from "#lib/server/reasoningEffort.ts";
import {
	linkedRequestSignal,
	streamIdleTimeoutMs,
	withIdleTimeout,
} from "#lib/server/textGeneration/utils/idleTimeout.ts";
import { appConfig } from "#lib/server/appConfig.ts";
// uuid import removed (no tool call ids)

export const endpointOAIParametersSchema = z.object({
	weight: z.number().int().positive().default(1),
	model: z.any().optional(),
	type: z.literal("openai"),
	baseURL: z.string().url().default("https://api.openai.com/v1"),
	apiKey: z.string().default(appConfig.OPENAI_API_KEY || "sk-"),
	completion: z
		.union([z.literal("completions"), z.literal("chat_completions")])
		.default("chat_completions"),
	defaultHeaders: z.record(z.string(), z.string()).optional(),
	defaultQuery: z.record(z.string(), z.string()).optional(),
	extraBody: z.record(z.string(), z.any()).optional(),
	multimodal: z
		.object({
			// Restricted to the most widely-supported formats; the limits are the shared default.
			image: createImageProcessorOptionsValidator(DEFAULT_IMAGE_PROCESSOR_OPTIONS),
		})
		// prefault, not default: the empty object is parsed, so the image options fill in
		// their own defaults (zod 3 behaved this way; zod 4's default skips the parse).
		.prefault({}),
	/* enable use of max_completion_tokens in place of max_tokens */
	useCompletionTokens: z.boolean().default(false),
	streamingSupported: z.boolean().default(true),
});

/** True when `baseURL` is the gateway (`OPENAI_BASE_URL`, trailing slashes ignored) or under it. */
function isGatewayBase(baseURL: string): boolean {
	const gateway = appConfig.OPENAI_BASE_URL?.trim().replace(/\/+$/, "");
	if (!gateway) return false;
	const base = baseURL.trim().replace(/\/+$/, "");
	return base === gateway || base.startsWith(`${gateway}/`);
}

export async function endpointOai(
	input: z.input<typeof endpointOAIParametersSchema>
): Promise<Endpoint> {
	const {
		baseURL,
		apiKey,
		completion,
		model,
		defaultHeaders,
		defaultQuery,
		multimodal,
		extraBody,
		useCompletionTokens,
		streamingSupported,
	} = endpointOAIParametersSchema.parse(input);

	let OpenAI;
	try {
		OpenAI = (await import("openai")).OpenAI;
	} catch (e) {
		throw new Error("Failed to import OpenAI", { cause: e });
	}

	// Store router metadata if captured
	let routerMetadata: { route?: string; model?: string; provider?: string } = {};

	// Custom fetch wrapper to capture response headers for router metadata
	const customFetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		// The request id is for the gateway; an endpoint elsewhere gets a plain fetch.
		const response = await (isGatewayBase(baseURL) ? gatewayFetch : fetch)(
			url,
			withoutContentLength(init)
		);

		// Capture router headers if present (fallback for non-streaming)
		const routeHeader = response.headers.get("X-Router-Route");
		const modelHeader = response.headers.get("X-Router-Model");
		const providerHeader = response.headers.get("x-inference-provider");

		if (routeHeader && modelHeader) {
			routerMetadata = {
				route: routeHeader,
				model: modelHeader,
				provider: providerHeader || undefined,
			};
		} else if (providerHeader) {
			// Even without router metadata, capture provider info
			routerMetadata = {
				provider: providerHeader,
			};
		}

		return response;
	};

	const openai = new OpenAI({
		apiKey: apiKey || "sk-",
		baseURL,
		defaultHeaders: {
			...defaultHeaders,
		},
		defaultQuery,
		// The wait for response headers; the idle watchdog covers the stream after.
		timeout: streamIdleTimeoutMs(),
		fetch: guardReasoningEffort(customFetch),
	});

	const imageOptions = imageProcessorOptionsFor({
		endpoints: [{ multimodal }],
		imageLimits: model.imageLimits,
	});
	const imageProcessor = makeImageProcessor(imageOptions);
	const imageBudget = {
		bytes: imageOptions.totalBudgetMB * 1000 * 1000,
		historyProcessor: makeImageProcessor(historyImageOptions(imageOptions)),
	};

	if (completion === "completions") {
		return async ({
			messages,
			preprompt,
			generateSettings,
			conversationId,
			messageId,
			locals,
			abortSignal,
		}) => {
			const prompt = await buildPrompt({
				messages,
				preprompt,
				model,
			});

			const modelId = model.id ?? model.name;

			const parameters = { ...model.parameters, ...generateSettings };
			const body: CompletionCreateParamsStreaming = {
				model: modelId,
				prompt,
				stream: true,
				max_tokens: parameters?.max_tokens,
				stop: parameters?.stop,
				temperature: parameters?.temperature,
				top_p: parameters?.top_p,
				frequency_penalty: parameters?.frequency_penalty,
				presence_penalty: parameters?.presence_penalty,
			};

			const req = linkedRequestSignal(abortSignal);
			const openAICompletion = await openai.completions.create(body, {
				body: { ...body, ...extraBody },
				headers: {
					"ChatUI-Conversation-ID": conversationId?.toString() ?? "",
					...(appConfig.USE_USER_TOKEN && locals?.token
						? { Authorization: `Bearer ${locals.token}` }
						: {}),
					// Which group pays, when the person chose one (ADR 0061).
					...billToHeader(locals?.billingOrganization),
					...turnTagHeader(messageId, conversationId),
					...sessionHeader(conversationId),
				},
				signal: req.signal,
			});

			return openAICompletionToTextGenerationStream(
				withIdleTimeout(openAICompletion, { onIdle: req.abort })
			);
		};
	} else if (completion === "chat_completions") {
		return async ({
			messages,
			preprompt,
			generateSettings,
			conversationId,
			messageId,
			isMultimodal,
			locals,
			abortSignal,
			reasoningEffort,
			reasoningOverride,
			artifactHistory,
			currentTime,
			turnContext,
		}) => {
			// Hoisted above the message prep so the history budget can reserve the
			// reply allowance this request will actually ask for.
			const parameters = { ...model.parameters, ...generateSettings };

			// Format messages for the chat API, handling multimodal content if supported.
			// attachReasoning re-attaches persisted reasoning as reasoning_content on
			// past assistant turns (preserved-thinking models condition on it). The
			// per-user reasoning override wins in both directions, else the model's
			// policy decides — on by default, off only for a blocklisted family
			// (see reasoningPolicy.ts). A model that emitted no reasoning has none
			// to replay, so defaulting on cannot invent one; tool replay stays off
			// here since this path never declares tools.
			// currentProducerModel is this call's own model: it gates
			// reasoning_content to history this same model actually produced.
			let messagesOpenAI: OpenAI.Chat.Completions.ChatCompletionMessageParam[] =
				await prepareMessagesWithFiles(messages, imageProcessor, isMultimodal ?? model.multimodal, {
					imageBudget,
					attachReasoning: reasoningOverride ?? model.preservesReasoning !== false,
					currentProducerModel: model.id ?? model.name,
					contextLengthTokens: model.contextLength,
					maxOutputTokens: parameters?.max_tokens,
					timezone: locals?.timezone,
					...(currentTime ? { now: currentTime } : {}),
					...(turnContext ? { turnContext } : {}),
					...(artifactHistory ? { artifactHistory } : {}),
				});

			// Normalize preprompt and handle empty values
			const normalizedPreprompt = typeof preprompt === "string" ? preprompt.trim() : "";

			// Check if a system message already exists as the first message
			const hasSystemMessage = messagesOpenAI.length > 0 && messagesOpenAI[0]?.role === "system";

			if (hasSystemMessage) {
				// Prepend normalized preprompt to existing system content when non-empty
				if (normalizedPreprompt) {
					const userSystemPrompt =
						(typeof messagesOpenAI[0].content === "string"
							? (messagesOpenAI[0].content as string)
							: "") || "";
					messagesOpenAI[0].content =
						normalizedPreprompt + (userSystemPrompt ? "\n\n" + userSystemPrompt : "");
				}
			} else {
				// Insert a system message only if the preprompt is non-empty
				if (normalizedPreprompt) {
					messagesOpenAI = [{ role: "system", content: normalizedPreprompt }, ...messagesOpenAI];
				}
			}

			const modelId = model.id ?? model.name;

			const body = {
				model: modelId,
				// Never end on an assistant message: that is a prefill, and recent Anthropic models 400 on it.
				messages: endOnUserTurn(messagesOpenAI, "endpoint"),
				stream: streamingSupported,
				// The usage chunk is where the gateway puts the turn's token counts,
				// cost and redaction summary.
				...(streamingSupported ? { stream_options: { include_usage: true } } : {}),
				// Support two different ways of specifying token limits depending on the model
				...(useCompletionTokens
					? { max_completion_tokens: parameters?.max_tokens }
					: { max_tokens: parameters?.max_tokens }),
				stop: parameters?.stop,
				temperature: parameters?.temperature,
				top_p: parameters?.top_p,
				frequency_penalty: parameters?.frequency_penalty,
				presence_penalty: parameters?.presence_penalty,
				// The wire guard (reasoningEffort.ts) owns what the model takes; the SDK type is narrower.
				...(reasoningEffort ? { reasoning_effort: reasoningEffort as SdkEffort } : {}),
			};

			// Handle both streaming and non-streaming responses with appropriate processors
			if (streamingSupported) {
				const req = linkedRequestSignal(abortSignal);
				const openChatAICompletion = await openai.chat.completions.create(
					body as ChatCompletionCreateParamsStreaming,
					{
						body: { ...body, ...extraBody },
						headers: {
							"ChatUI-Conversation-ID": conversationId?.toString() ?? "",
							...(appConfig.USE_USER_TOKEN && locals?.token
								? { Authorization: `Bearer ${locals.token}` }
								: {}),
							// Which group pays, when the person chose one (ADR 0061).
							...billToHeader(locals?.billingOrganization),
							...redactionRequestHeaders(locals),
							...turnTagHeader(messageId, conversationId),
							...sessionHeader(conversationId),
						},
						signal: req.signal,
					}
				);
				return openAIChatToTextGenerationStream(
					withIdleTimeout(openChatAICompletion, { onIdle: req.abort }),
					() => routerMetadata
				);
			} else {
				const openChatAICompletion = await openai.chat.completions.create(
					body as ChatCompletionCreateParamsNonStreaming,
					{
						body: { ...body, ...extraBody },
						headers: {
							"ChatUI-Conversation-ID": conversationId?.toString() ?? "",
							...(appConfig.USE_USER_TOKEN && locals?.token
								? { Authorization: `Bearer ${locals.token}` }
								: {}),
							// Which group pays, when the person chose one (ADR 0061).
							...billToHeader(locals?.billingOrganization),
							...redactionRequestHeaders(locals),
							...turnTagHeader(messageId, conversationId),
							...sessionHeader(conversationId),
						},
						signal: abortSignal,
					}
				);
				return openAIChatToTextGenerationSingle(openChatAICompletion, () => routerMetadata);
			}
		};
	} else {
		throw new Error("Invalid completion type");
	}
}
