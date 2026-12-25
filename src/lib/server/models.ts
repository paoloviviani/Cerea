import { building } from "$app/env";
import { gatewayFetch, pystinoRequestIdOf } from "#lib/server/gatewayFetch.ts";
import { config } from "#lib/server/config.ts";
import type { ChatTemplateInput } from "#lib/types/Template.ts";
import { z } from "zod";
import endpoints, { endpointSchema, type Endpoint } from "./endpoints/endpoints";
import { imageLimitsSchema } from "./endpoints/images";

import JSON5 from "json5";
import { logger } from "#lib/server/logger.ts";
import { normaliseEfforts } from "#lib/utils/reasoningEfforts.ts";
import { preservesReasoningByDefault } from "#lib/server/reasoningPolicy.ts";
import { assertModelModeValid, isPystinoMode, sanitizeJSONEnv } from "#lib/server/modelMode.ts";
import { appConfig } from "#lib/server/appConfig.ts";

type Optional<T, K extends keyof T> = Pick<Partial<T>, K> & Omit<T, K>;

const modelConfig = z.object({
	/** Used as an identifier in DB */
	id: z.string().optional(),
	/** Used to link to the model page, and for inference */
	name: z.string().default(""),
	displayName: z.string().min(1).optional(),
	description: z.string().min(1).optional(),
	logoUrl: z.string().url().optional(),
	websiteUrl: z.string().url().optional(),
	modelUrl: z.string().url().optional(),
	tokenizer: z.never().optional(),
	datasetName: z.string().min(1).optional(),
	datasetUrl: z.string().url().optional(),
	preprompt: z.string().default(""),
	prepromptUrl: z.string().url().optional(),
	chatPromptTemplate: z.never().optional(),
	promptExamples: z
		.array(
			z.object({
				title: z.string().min(1),
				prompt: z.string().min(1),
			})
		)
		.optional(),
	endpoints: z.array(endpointSchema).optional(),
	providers: z
		.array(
			z
				.object({
					supports_tools: z.boolean().optional(),
					context_length: z.number().int().positive().optional(),
				})
				.passthrough()
		)
		.optional(),
	/**
	 * Context window in tokens, aggregated across providers. Used to bound how
	 * much conversation history is sent; absent when no provider reports one.
	 */
	contextLength: z.number().int().positive().optional(),
	parameters: z
		.object({
			temperature: z.number().min(0).max(2).optional(),
			truncate: z.number().int().positive().optional(),
			max_tokens: z.number().int().positive().optional(),
			stop: z.array(z.string()).optional(),
			top_p: z.number().positive().optional(),
			top_k: z.number().positive().optional(),
			frequency_penalty: z.number().min(-2).max(2).optional(),
			presence_penalty: z.number().min(-2).max(2).optional(),
		})
		.passthrough()
		.optional(),
	multimodal: z.boolean().default(false),
	multimodalAcceptedMimetypes: z.array(z.string()).optional(),
	/**
	 * How images are fitted before they reach this model (attachments and pictures a tool returns). Any
	 * field left out keeps the default: 2048 px on each side, 3.75 MB per image, 45 MB per request.
	 * Bounds: 256-8192 px, 0.25-20 MB per image, at most 45 MB per request.
	 * Set it in a MODELS override, e.g. `"imageLimits": {"maxWidth": 1568, "maxHeight": 1568}`.
	 */
	imageLimits: imageLimitsSchema.optional(),
	/**
	 * A MODELS override only: `false` switches pictures in tool turns (`look_doc`) off for this model, `true`
	 * switches them on where the gateway's listing would have them off. The outcome is `toolImagesOff`.
	 */
	toolImages: z.boolean().optional(),
	/**
	 * Derived in `buildModels`, after the MODELS merge: pictures in tool turns are explicitly off. Separate from
	 * "not an image model" (`multimodal`), because a MODELS `multimodal: true` or the user's image switch can
	 * make a model an image model that the listing did not.
	 */
	toolImagesOff: z.boolean().optional(),
	// Aggregated tool-calling capability across providers (HF router)
	supportsTools: z.boolean().default(false),
	// Reasoning-capable model (accepts `reasoning_effort` parameter). Drives the
	// Thinking-effort control only — whether prior reasoning is echoed back is
	// `preservesReasoning`, which defaults on and is derived, not opted into.
	supportsReasoning: z.boolean().default(false),
	/**
	 * The thinking levels the model accepts, as the gateway catalogue declares
	 * them (`reasoning_efforts`). Absent = unknown: the Effort menu keeps its
	 * three usual levels and nothing is mapped. See `utils/reasoningEfforts.ts`.
	 */
	reasoningEfforts: z.array(z.string()).optional(),
	/** The level the gateway applies to a request that names none, when the model has one. */
	defaultReasoningEffort: z.string().optional(),
	/**
	 * Whether the model may be sent its own prior reasoning back. Derived from
	 * the id (see reasoningPolicy.ts) when the config says nothing; an explicit
	 * entry here wins, so a backend needing the opposite can say so per model.
	 */
	preservesReasoning: z.boolean().optional(),
	// Opt-in artifacts: when true, the model is instructed to emit <artifact>
	// blocks rendered in the side panel. Set per model via MODELS overrides.
	supportsArtifacts: z.boolean().default(false),
	/**
	 * Which artifact surface the model uses once artifacts are enabled for the
	 * turn: the `artifact` tool, or inline `<artifact>` tags. Absent means the
	 * default — `"tool"` when the model also supports tools, else `"tags"`.
	 * Set per model via MODELS overrides; presets may override per turn.
	 */
	artifactsMode: z.enum(["tool", "tags"]).optional(),
	/** A model the user added with their own key (gateway BYOK, id `my/<name>`). */
	byok: z.boolean().optional(),
	/** The gateway's `is_public`: granted to every user. Absent when it does not say. */
	isPublic: z.boolean().optional(),
	unlisted: z.boolean().default(false),
	embeddingModel: z.never().optional(),
	/** Used to enable/disable system prompt usage */
	systemRoleSupported: z.boolean().default(true),
});

type ModelConfig = z.infer<typeof modelConfig>;

/**
 * The shape of `modelConfig` with every field optional and no defaults. zod 4 applies a default
 * inside `.optional()`, so `modelConfig.partial()` would give each override entry the defaults
 * of the config (`multimodal: false`, `supportsTools: false`, ...) and the spread over the
 * listed model would overwrite what the gateway reported.
 */
function optionalWithoutDefaults<T extends Record<string, z.ZodType>>(
	shape: T
): { [K in keyof T]: z.ZodOptional<T[K] extends z.ZodDefault<infer Inner> ? Inner : T[K]> } {
	return Object.fromEntries(
		Object.entries(shape).map(([key, field]) => [
			key,
			z.optional(field instanceof z.ZodDefault ? field.unwrap() : field),
		])
	) as never;
}

// `isPublic` is the gateway's statement about who may use a model: a MODELS entry cannot set it.
const overrideEntrySchema = z
	.object(optionalWithoutDefaults(modelConfig.omit({ isPublic: true }).shape))
	.extend({
		id: z.string().optional(),
		name: z.string().optional(),
	})
	.refine((value) => Boolean((value.id ?? value.name)?.trim()), {
		message: "Model override entry must provide an id or name",
	});

type ModelOverride = z.infer<typeof overrideEntrySchema>;

const openaiBaseUrl = appConfig.OPENAI_BASE_URL
	? appConfig.OPENAI_BASE_URL.replace(/\/$/, "")
	: undefined;

const listSchema = z
	.object({
		// Every optional field is `.nullish()`, not `.optional()`: the gateway
		// sends JSON null for an Optional it has no value for, and one strict
		// field fails the whole listing, so the chat cannot boot. 0.15.5 did
		// that on `display_name`, 0.15.12 on `description`.
		data: z.array(
			z.object({
				id: z.string(),
				description: z.string().nullish(),
				// The gateway's own window for the model (an alias carries it
				// too). The HF router reports per-provider `context_length` instead.
				context_window: z.number().nullish(),
				// Pystino reports what surface a model serves. Absent on a
				// generic OpenAI-compatible endpoint, which is why the filter
				// below treats missing as chat rather than as unusable.
				kind: z.string().nullish(),
				providers: z
					.array(
						z
							.object({
								supports_tools: z.boolean().nullish(),
								// Any number: a 0 must not fail the whole listing; it is ignored below.
								context_length: z.number().nullish(),
							})
							.passthrough()
					)
					.nullish(),
				architecture: z
					.object({
						input_modalities: z.array(z.string()).nullish(),
					})
					.passthrough()
					.nullish(),
				// Pystino's own, flat and per model (ADR 0031). `supported_features`
				// is deliberately an open set of strings rather than a boolean per
				// feature, so this is matched by membership.
				input_modalities: z.array(z.string()).nullish(),
				output_modalities: z.array(z.string()).nullish(),
				supported_features: z.array(z.string()).nullish(),
				// The thinking levels the model accepts and the one applied when a request
				// names none (Pystino `reasoning_efforts`, `default_reasoning_effort`).
				// Both null until an administrator sets them; Pystino 0.37.0 sends no
				// `reasoning_efforts` at all.
				reasoning_efforts: z.array(z.string()).nullish(),
				default_reasoning_effort: z.string().nullish(),
				// What a client's model picker should show. Distinct from `id`,
				// which is what a request carries and what every stored reference
				// (a conversation's model, a custom model's base) keys on, so this
				// is only ever the label. Absent, null (what the gateway sends for
				// an unnamed model: its ModelCard has `display_name: str | None`)
				// or blank all mean "name it as the id". Strictness here fails the
				// whole listing, so the chat could not boot: 0.15.5 did exactly
				// that on `null`.
				display_name: z.string().nullish(),
				// Gateway BYOK: true on a user's own-key model (id `my/<name>`); absent or
				// null on deployment models. Nullish like every gateway field.
				byok: z.boolean().nullish(),
				// Pystino: the model (or alias, which has its own flag) is open to every user.
				is_public: z.boolean().nullish(),
			})
		),
	})
	.passthrough();

function getChatPromptRender(_m: ModelConfig): (inputs: ChatTemplateInput) => string {
	// Minimal template to support legacy "completions" flow if ever used.
	// We avoid any tokenizer/Jinja usage in this build.
	return ({ messages, preprompt }) => {
		const parts: string[] = [];
		if (preprompt) parts.push(`[SYSTEM]\n${preprompt}`);
		for (const msg of messages) {
			const role = msg.from === "assistant" ? "ASSISTANT" : msg.from.toUpperCase();
			parts.push(`[${role}]\n${msg.content}`);
		}
		parts.push(`[ASSISTANT]`);
		return parts.join("\n\n");
	};
}

const processModel = async (m: ModelConfig) => ({
	...m,
	chatPromptRender: await getChatPromptRender(m),
	id: m.id || m.name,
	displayName: m.displayName || m.name,
	preprompt: m.prepromptUrl ? await fetch(m.prepromptUrl).then((r) => r.text()) : m.preprompt,
	parameters: { ...m.parameters, stop_sequences: m.parameters?.stop },
	unlisted: m.unlisted ?? false,
});

const addEndpoint = (m: Awaited<ReturnType<typeof processModel>>) => ({
	...m,
	getEndpoint: async (): Promise<Endpoint> => {
		if (!m.endpoints || m.endpoints.length === 0) {
			throw new Error("No endpoints configured. This build requires OpenAI-compatible endpoints.");
		}
		// Only support OpenAI-compatible endpoints in this build
		const endpoint = m.endpoints[0];
		if (endpoint.type !== "openai") {
			throw new Error("Only 'openai' endpoint type is supported in this build");
		}
		return await endpoints.openai({ ...endpoint, model: m });
	},
});

const getModelOverrides = (): ModelOverride[] => {
	const overridesEnv = (appConfig.MODELS as string | undefined) ?? "";

	if (!overridesEnv.trim()) {
		return [];
	}

	try {
		return z.array(overrideEntrySchema).parse(JSON5.parse(sanitizeJSONEnv(overridesEnv, "[]")));
	} catch (error) {
		logger.error(error, "[models] Failed to parse MODELS overrides");
		return [];
	}
};

export type ProcessedModel = Awaited<ReturnType<typeof addEndpoint>>;

export let models: ProcessedModel[] = [];
export let defaultModel: ProcessedModel | undefined = undefined;
export let taskModel: ProcessedModel | undefined = undefined;
export let validModelIdSchema: z.ZodType<string> = z.string();

const createValidModelIdSchema = (modelList: ProcessedModel[]): z.ZodType<string> => {
	// Empty catalogue: accept any string rather than reject everything. With
	// no ids to validate against, a refine() would refuse the model a
	// conversation is already on — but there are no conversations to serve
	// yet either, and the point of this state is to *boot* while the operator
	// has not added a provider. The first successful publish rebuilds the
	// schema into a real membership check.
	if (modelList.length === 0) {
		return z.string();
	}
	const ids = new Set(modelList.map((m) => m.id));
	return z.string().refine((value) => ids.has(value), "Invalid model id");
};

const resolveTaskModel = (modelList: ProcessedModel[]): ProcessedModel | undefined => {
	// Undefined, not a throw: a deployment whose gateway holds no chat model
	// yet still boots (the operator adds one through the console, and the
	// TTL refresh picks it up). A caller reaching for taskModel with no
	// catalogue has nothing to generate with and reports that — which is the
	// honest answer, not a boot failure.
	if (modelList.length === 0) {
		return undefined;
	}

	if (appConfig.TASK_MODEL) {
		const preferred = modelList.find(
			(m) => m.name === appConfig.TASK_MODEL || m.id === appConfig.TASK_MODEL
		);
		if (preferred) {
			return preferred;
		}
	}

	return modelList[0];
};

type ListEntry = z.infer<typeof listSchema>["data"][number];

/** One gateway `/models` entry as a model config. Shared by the catalogue and a caller's own (BYOK) entries. */
const toModelConfig = (
	m: ListEntry,
	baseURL: string,
	gatewayKnowsToolImages: boolean
): ModelConfig => {
	// Gateway first, then the HuggingFace router's nested shape. A
	// deployment has one or the other, never both, and reading only the
	// HF shape is why a gateway's models all reported no capabilities.
	const inputModalities = [
		...(m.input_modalities ?? []),
		...(m.architecture?.input_modalities ?? []),
	].map((modality) => modality.toLowerCase());
	const features = (m.supported_features ?? []).map((feature) => feature.toLowerCase());

	const supportsImageInput =
		inputModalities.includes("image") || inputModalities.includes("vision");

	// The gateway says so per model; on the HF router, any provider
	// supporting tools makes the model tool-capable.
	const supportsTools =
		features.includes("tools") ||
		Boolean((m.providers ?? []).some((p) => p?.supports_tools === true));

	const supportsReasoning = features.includes("reasoning");
	// Smallest window any provider offers, not the largest: with
	// `provider: "auto"` the router picks, so a request sized for the
	// roomiest provider would overflow whichever one actually serves it.
	const reportedContexts = [
		m.context_window,
		...(m.providers ?? []).map((p) => p?.context_length),
	].filter((n): n is number => typeof n === "number" && n > 0);
	const contextLength = reportedContexts.length ? Math.min(...reportedContexts) : undefined;
	return {
		id: m.id,
		name: m.id,
		// The gateway's own name for the model when it has one — an
		// administrator sets it on the console's model page and it is what
		// a picker shows. `id` stays the id: it is what a request sends
		// and what stored references key on.
		displayName: m.display_name?.trim() || m.id,
		description: m.description ?? undefined,
		byok: m.byok === true ? true : undefined,
		isPublic: m.is_public ?? undefined,
		providers: m.providers ?? undefined,
		contextLength,
		// Derived, not opted into: see reasoningPolicy.ts. A MODELS override
		// with an explicit value replaces this in the merge below.
		preservesReasoning: preservesReasoningByDefault(m.id),
		multimodal: supportsImageInput,
		// Explicitly off only when the gateway knows the capability, the model takes images and does not
		// list it. The MODELS merge below can still change that.
		toolImagesOff:
			gatewayKnowsToolImages && supportsImageInput && !features.includes("tool_images"),
		multimodalAcceptedMimetypes: supportsImageInput ? ["image/*"] : undefined,
		supportsTools,
		supportsReasoning,
		reasoningEfforts: normaliseEfforts(m.reasoning_efforts ?? undefined),
		defaultReasoningEffort: m.default_reasoning_effort?.trim().toLowerCase() || undefined,
		endpoints: [
			{
				type: "openai" as const,
				baseURL,
				// apiKey will be taken from OPENAI_API_KEY automatically
			},
		],
	} as ModelConfig;
};

/**
 * The caller's own (BYOK) models from their per-caller `/v1/models` body, as
 * the same ProcessedModel the catalogue holds. Built per request and never
 * stored: the shared catalogue is built without a user token and must not
 * learn one user's private entries. Entries that are not `byok: true`, not
 * `my/...` or not chat models are ignored; the catalogue already has the rest.
 */
export async function buildByokModels(json: unknown): Promise<ProcessedModel[]> {
	if (!openaiBaseUrl) return [];
	const parsed = listSchema.safeParse(json);
	if (!parsed.success) return [];
	const CHAT = new Set(["chat", "text", "completion", "completions"]);
	const own = parsed.data.data.filter(
		(m) => m.byok === true && m.id.startsWith("my/") && (!m.kind || CHAT.has(m.kind.toLowerCase()))
	);
	return Promise.all(
		own.map((m) =>
			processModel(toModelConfig(m, openaiBaseUrl, false)).then(addEndpoint)
		) as Promise<ProcessedModel>[]
	);
}

const buildModels = async (): Promise<ProcessedModel[]> => {
	if (!openaiBaseUrl) {
		logger.error(
			"OPENAI_BASE_URL is required. Set it to an OpenAI-compatible base (a Pystino gateway's /v1, or any other)."
		);
		throw new Error("OPENAI_BASE_URL not set");
	}

	try {
		const baseURL = openaiBaseUrl;
		logger.info({ baseURL }, "[models] Using OpenAI-compatible base URL");

		// Pystino mode never sends a shared key: the catalogue is fetched without
		// one (the gateway answers /v1/models publicly, ADR 0081) and filtered per
		// person afterwards (`visibleModels`). A key here would also hide models
		// people are entitled to. Standalone mode has the shared key and uses it.
		const authToken = isPystinoMode(config) ? undefined : appConfig.OPENAI_API_KEY;

		// Standalone: use the key from the start to avoid rate limiting, since
		// some APIs rate-limit unauthenticated requests more aggressively.
		const response = await gatewayFetch(`${baseURL}/models`, {
			headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
		});
		logger.info(
			{ status: response.status, ...pystinoRequestIdOf(response) },
			"[models] First fetch status"
		);
		if (!response.ok && response.status === 401 && !authToken) {
			// If we get 401 and didn't have a token, there's nothing we can do
			throw new Error(
				`Failed to fetch ${baseURL}/models: ${response.status} ${response.statusText} (no auth token available)`
			);
		}
		if (!response.ok) {
			throw new Error(
				`Failed to fetch ${baseURL}/models: ${response.status} ${response.statusText}`
			);
		}
		const json = await response.json();
		logger.info({ keys: Object.keys(json || {}) }, "[models] Response keys");

		const parsed = listSchema.parse(json);
		logger.info({ count: parsed.data.length }, "[models] Parsed models count");

		// Only models that can serve a chat completion.
		//
		// A gateway may expose surfaces this application does not speak. Pystino
		// serves OCR at /v1/ocr, images at /v1/images and embeddings at
		// /v1/embeddings, and lists them all in /v1/models with a `kind`. Offering
		// one in the model picker produces a chat that can never work: the gateway
		// answers `400 'local-documents' is an ocr model. Use /v1/ocr for it.`,
		// which is correct and permanent — so "Retry" cannot help, and the message
		// reads like an outage.
		//
		// Absent `kind` means chat, because a plain OpenAI-compatible endpoint does
		// not send one and every model it lists is a chat model. Filtering on a
		// field that may not exist must not empty the catalogue.
		const CHAT_KINDS = new Set(["chat", "text", "completion", "completions"]);
		// A user's own-key model (`byok`) is never part of the shared catalogue:
		// it is another user's private entry if a token ever reached this fetch, and
		// is added per caller from their own list (`buildByokModels`).
		const serves = parsed.data.filter(
			(m) => m.byok !== true && (!m.kind || CHAT_KINDS.has(m.kind.toLowerCase()))
		);
		const skipped = parsed.data.length - serves.length;
		if (skipped > 0) {
			logger.info(
				{
					skipped,
					kinds: [...new Set(parsed.data.filter((m) => !serves.includes(m)).map((m) => m.kind))],
				},
				"[models] Skipped models that do not serve chat completions"
			);
		}

		// Does the gateway know the `tool_images` capability at all? This comes from the main `/models` listing:
		// a MODELS entry that points at another endpoint inherits it unless it carries its own `endpoints`, in
		// which case it is treated like a standalone endpoint (only an explicit `toolImages` changes it). Pystino lists it on every model that
		// takes images (an admin may switch it off per model), so "at least one chat model lists it" tells
		// a gateway that has the feature from one that does not (an older Pystino, a plain OpenAI-compatible
		// endpoint). Only in the first case does a model that does not list it mean "off"; in the second the
		// absence says nothing, so the rule falls back to "accepts images". A listing in which every model
		// has it switched off looks like the second case: tool pictures stay on there until one model
		// lists it again, which is the safe direction because the retry below covers a model that rejects them.
		const gatewayKnowsToolImages = serves.some((m) =>
			(m.supported_features ?? []).some((feature) => feature.toLowerCase() === "tool_images")
		);

		let modelsRaw = serves.map((m) => toModelConfig(m, baseURL, gatewayKnowsToolImages));

		const overrides = getModelOverrides();

		if (overrides.length) {
			const overrideMap = new Map<string, ModelOverride>();
			for (const override of overrides) {
				for (const key of [override.id, override.name]) {
					const trimmed = key?.trim();
					if (trimmed) overrideMap.set(trimmed, override);
				}
			}

			modelsRaw = modelsRaw.map((model) => {
				const override = overrideMap.get(model.id ?? "") ?? overrideMap.get(model.name ?? "");
				if (!override) return model;

				const { id, name, ...rest } = override;
				void id;
				void name;

				return {
					...model,
					...rest,
					// After the merge, so a `multimodal: true` override is not mistaken for "off". An explicit
					// `toolImages` wins; an override with its own endpoints no longer sits behind the listing.
					toolImagesOff:
						override.toolImages !== undefined
							? !override.toolImages
							: override.endpoints?.length
								? false
								: model.toolImagesOff,
				};
			});
		}

		const builtModels = await Promise.all(modelsRaw.map((e) => processModel(e).then(addEndpoint)));

		return builtModels as ProcessedModel[];
	} catch (e) {
		logger.error(e, "Failed to load models from OpenAI base URL");
		throw e;
	}
};

/**
 * Rebuild the catalogue and publish it.
 *
 * `models`, `defaultModel`, `taskModel` and `validModelIdSchema` are
 * `export let`, and ESM exports are *live bindings* — reassigning them here is
 * seen by every module that imported them. That is what makes a refresh
 * possible at all without touching the twenty files that import `models`.
 *
 * **A failed rebuild keeps the catalogue that is in force.** The old list is
 * stale, and stale is very much better than empty: emptying it would take every
 * model away from every user, turn `defaultModel` undefined, and make
 * `validModelIdSchema` reject the model the conversation is already on. A
 * gateway blip must not do that.
 */
const publishModels = async (): Promise<void> => {
	const startedAt = Date.now();
	const newModels = await buildModels();

	// An empty catalogue is published, not thrown: the operator's own
	// provider decision ("providers are console-only") means a fresh
	// install legitimately answers zero chat models, and the chat dying in
	// a crash loop until someone opens the console takes the sign-in page
	// down with it — the console is the way to fix it. The TTL refresh
	// picks the catalogue up the moment a model appears. Unchanged: a
	// *fetch failure* still throws, here and at startup — an unreachable
	// gateway is a real outage, and this state must not swallow it.
	models = newModels;
	defaultModel = models[0];
	taskModel = resolveTaskModel(models);
	validModelIdSchema = createValidModelIdSchema(models);
	builtAt = Date.now();

	logger.info(
		{ total: models.length, durationMs: Date.now() - startedAt },
		"[models] Model cache built"
	);
};

let builtAt = 0;
let rebuilding: Promise<void> | null = null;

/**
 * How long a catalogue is trusted before the next read rebuilds it.
 *
 * A minute rather than seconds: the rebuild costs one request to the gateway
 * plus the override merge, and the list changes hourly at most. Rebuilding
 * per request would put a round trip in front of every page load.
 */
const MODEL_TTL_MS = 60_000;

/**
 * The catalogue, rebuilt if it has gone stale.
 *
 * Concurrent callers share one rebuild: without the in-flight promise, a burst
 * of page loads after the TTL expires would each start their own fetch and the
 * last to finish would win, which is both wasteful and a way to publish an
 * older answer than one already published.
 *
 * Callers that simply want to *read* the catalogue should keep importing
 * `models` directly. This exists for the paths that must not miss something
 * created a moment ago — listing what a person may choose, and resolving what
 * they just chose.
 */
export const ensureModelsFresh = async (): Promise<ProcessedModel[]> => {
	if (building) return models;
	if (Date.now() - builtAt < MODEL_TTL_MS) return models;
	if (!rebuilding) {
		rebuilding = publishModels()
			.catch((error) => {
				// Deliberately swallowed: see `publishModels`. Logged once per
				// failed attempt rather than per waiting caller.
				logger.warn(error, "[models] Refresh failed; keeping the catalogue in force");
				// Back off for a full TTL rather than retrying on every request
				// while the gateway is down.
				builtAt = Date.now();
			})
			.finally(() => {
				rebuilding = null;
			});
	}
	await rebuilding;
	return models;
};

// Skip the initial fetch during `vite build`: SvelteKit's analyse phase imports this
// module, and hitting the live router from CI builds fails on rate limits (429).
//
// The startup build still throws when the gateway is unreachable (a worker
// that cannot talk to its backend is down, loudly), but an empty catalogue is
// not that: it publishes empty and the TTL refresh heals it the minute the
// operator adds a provider through the console — the console the chat must be
// up to serve.
if (!building) {
	assertModelModeValid(config);
	await publishModels();
}

export const validateModel = (_models: BackendModel[]) => {
	// Empty catalogue: same rule as `createValidModelIdSchema` above — accept
	// any string rather than crash building the enum (`z.enum` needs at least
	// one value, and `_models[0]` doesn't exist to give it one).
	if (_models.length === 0) {
		return z.string();
	}
	// Zod enum function requires 2 parameters
	return z.enum([_models[0].id, ..._models.slice(1).map((m) => m.id)]);
};

// if `TASK_MODEL` is string & name of a model in `MODELS`, then we use `MODELS[TASK_MODEL]`, else we try to parse `TASK_MODEL` as a model config itself

// Built from `ProcessedModel` directly, not `typeof defaultModel`: this
// describes the shape of an actual model object (what a route gets back after
// finding/asserting one), not the "maybe nothing yet" state of the
// `defaultModel` binding — deriving it from that union fed `Optional`'s
// `Pick`/`Omit` a `T` TypeScript couldn't resolve, and every consumer of
// `BackendModel` (buildPrompt, endpoints, the conversation routes) saw
// `{}`/`never` instead of real fields once `defaultModel` gained `| undefined`.
export type BackendModel = Optional<
	ProcessedModel,
	"preprompt" | "parameters" | "multimodal" | "unlisted"
>;
