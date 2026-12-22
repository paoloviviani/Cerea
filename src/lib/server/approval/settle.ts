import type { ToolReviewAsk, ToolReviewer } from "#lib/types/ChatToolReview.ts";
import type { Decision, Unanswered } from "./decide";

/**
 * Performs the reviewer's part of a `review` decision (ADR 0154: the call stays with the caller, not
 * with `decide`). The caller builds the ask, with whatever context it holds (ADR 0156), and hands it
 * over unchanged. The reviewer allows or sends on: an allow is `run`, and anything else (it sends the
 * call on, it throws, it is absent) is what the decision said would happen then. A reviewer that
 * fails is never a silent allow. Any other decision comes back as it was.
 */
export async function settleReview(
	decision: Decision,
	ask: ToolReviewAsk,
	reviewer: ToolReviewer | undefined,
	options: { signal?: AbortSignal; onError?: (err: unknown) => void } = {}
): Promise<Exclude<Decision, { outcome: "review" }>> {
	if (decision.outcome !== "review") return decision;
	const otherwise: Unanswered = decision.otherwise;
	if (!reviewer) return otherwise;
	try {
		const verdict = await reviewer.review(ask, options.signal);
		return verdict.allow ? { outcome: "run" } : otherwise;
	} catch (err) {
		options.onError?.(err);
		return otherwise;
	}
}
