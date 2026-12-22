/**
 * Repairs for bad replies, each as data and a detect function that changes nothing; the engine
 * counts the retries.
 */
import { logger } from "#lib/server/logger.ts";
import type { Repair } from "./types";

/**
 * A reply with no calls, cut by the output limit, is not a finished summary — with reasoning
 * models it usually died mid-think. Nudge it to answer within budget; after `max` cuts, surface
 * whatever content exists rather than looping.
 */
export function lengthCutRepair<U, R>(options: {
	name: string;
	max: number;
	label: string;
}): Repair<U, R> {
	return {
		name: options.name,
		max: options.max,
		detect: ({ reply, state }) => {
			if (reply.toolCalls.length > 0 || reply.finishReason !== "length") return { kind: "none" };
			return {
				kind: "retry",
				append: [
					{
						role: "assistant",
						content:
							reply.content?.trim() || "(Response cut off by the output limit mid-reasoning.)",
					},
					{
						role: "user",
						content:
							"[SYSTEM: Your previous response hit the output limit before it finished. Continue: finish the step or produce the summary now, with minimal further reasoning.]",
					},
				],
				log: (attempt) =>
					logger.warn(
						{ iteration: state.round, attempt },
						`[${options.label}] response cut by the output limit; nudging to finish`
					),
			};
		},
	};
}
