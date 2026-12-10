import type { Conversation } from "$lib/types/Conversation";
import type { Settings } from "$lib/types/Settings";
import {
	isReasoningEffort,
	nearestEffort,
	normaliseEfforts,
	parseEffortRefusal,
	type ReasoningEffort,
} from "$lib/utils/reasoningEfforts";
import { logger } from "$lib/server/logger";
import type { ChatCompletionCreateParams } from "openai/resources/chat/completions";

/** The level type the OpenAI SDK knows, which is narrower than what gateways take (`off`, `xhigh`). */
export type SdkEffort = NonNullable<ChatCompletionCreateParams["reasoning_effort"]>;

/**
 * The thinking effort a turn goes out at, for a model that takes one: the
 * what this conversation chose, else the user's per-model default, else
 * nothing (the model's own default). One
 * resolver for every place that starts a turn, so they cannot disagree.
 */
export function effectiveReasoningEffort(
	conv: Pick<Conversation, "reasoningEffort">,
	settings: Pick<Settings, "reasoningEffortOverrides"> | null | undefined,
	modelId: string
): ReasoningEffort | undefined {
	return conv.reasoningEffort ?? settings?.reasoningEffortOverrides?.[modelId];
}

/** What the guard needs to know about a model. */
export interface EffortModelInfo {
	/** Levels the gateway catalogue declares; undefined = unknown. */
	reasoningEfforts?: readonly string[];
	/** The level the gateway applies to a request that names none. */
	defaultReasoningEffort?: string;
}

/**
 * Levels learned from a provider's own refusal (`400 ... expected xhigh, high,
 * low, or off`), per model id, kept for the life of the process. They win over
 * the catalogue: the provider has just said so, the catalogue may be wrong or
 * silent. A catalogue that declares nothing is the common case (vLLM does not
 * advertise them).
 */
const learned = new Map<string, ReasoningEffort[]>();

export function learnedEfforts(modelId: string): ReasoningEffort[] | undefined {
	return learned.get(modelId);
}

export function learnEfforts(modelId: string, levels: readonly string[]): void {
	const clean = normaliseEfforts(levels);
	if (clean) learned.set(modelId, clean);
}

/** For tests. */
export function forgetLearnedEfforts(): void {
	learned.clear();
}

/**
 * The level a request to `modelId` should carry, given what its caller asked
 * for (`asked`, undefined = nothing chosen).
 *
 * - A chosen level the model does not accept goes to the nearest it does.
 * - Nothing chosen, but the gateway would apply a default the model does not
 *   accept (an operator's mistake the model's own refusal would otherwise
 *   surface on every call that names no level: sub-agents, side calls), goes
 *   out as the nearest level the model does accept.
 * - Unknown support changes nothing.
 *
 * `undefined` means send no level.
 */
export function levelToSend(
	asked: string | undefined,
	modelId: string,
	info: EffortModelInfo | undefined
): ReasoningEffort | undefined {
	const supported = learned.get(modelId) ?? normaliseEfforts(info?.reasoningEfforts);
	if (asked !== undefined) {
		if (!isReasoningEffort(asked)) return undefined;
		return nearestEffort(asked, supported);
	}
	const dflt = info?.defaultReasoningEffort;
	if (supported && dflt && isReasoningEffort(dflt) && !supported.includes(dflt)) {
		return nearestEffort(dflt, supported);
	}
	return undefined;
}

type ModelLookup = (
	id: string
) => Promise<EffortModelInfo | undefined> | EffortModelInfo | undefined;

/** The catalogue's models, looked up late so this module does not import it at load (it imports the endpoints). */
const catalogueLookup: ModelLookup = async (id) => {
	const { models } = await import("$lib/server/models");
	return models.find((m) => m.id === id || m.name === id);
};

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * Wraps the `fetch` an OpenAI client uses, so every chat completion that leaves
 * for the gateway (the turn, a sub-agent on another model, a title, a summary)
 * carries only a thinking level its model accepts. Done on the wire rather than
 * at each call site because call sites keep multiplying and each builds its own
 * request; a level added there tomorrow is guarded too.
 *
 * It also listens: a 400 that says `reasoning_effort` and lists what is
 * expected teaches the process that model's levels, so the next request (the
 * user's Retry) goes out right whether or not the catalogue knew.
 */
export function guardReasoningEffort(
	inner: FetchLike,
	lookup: ModelLookup = catalogueLookup
): FetchLike {
	return async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		let modelId: string | undefined;
		let nextInit = init;
		if (/\/chat\/completions(\?|$)/.test(url) && typeof init?.body === "string") {
			try {
				const body = JSON.parse(init.body) as Record<string, unknown>;
				if (typeof body.model === "string") {
					modelId = body.model;
					// An OpenRouter-style `reasoning` object is its own choice: left alone.
					if (body.reasoning === undefined || body.reasoning === null) {
						const asked =
							typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined;
						const send = levelToSend(asked, modelId, await lookup(modelId));
						if (send !== asked) {
							if (send === undefined) delete body.reasoning_effort;
							else body.reasoning_effort = send;
							nextInit = { ...init, body: JSON.stringify(body) };
						}
					}
				}
			} catch {
				// Not JSON we can read: send it as it is.
			}
		}
		const res = await inner(input, nextInit);
		if (res.status === 400 && modelId) {
			try {
				const refusal = parseEffortRefusal(await res.clone().text());
				if (refusal && refusal.expected.length > 0) {
					learnEfforts(modelId, refusal.expected);
					logger.warn(
						{ model: modelId, rejected: refusal.rejected, expected: refusal.expected },
						"[reasoning] provider refused the thinking level; remembering what it accepts"
					);
				}
			} catch {
				// A body that cannot be read teaches nothing.
			}
		}
		return res;
	};
}
