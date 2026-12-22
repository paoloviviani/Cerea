/**
 * One call to the gateway's decision route (ADR 0100): `POST /v1/decisions` with one predicate
 * question; the answer is `answers[0].probability`. Anything that is not a probability is an
 * `error` with a reason the log and the card can say; the caller escalates on every one of them.
 */
import { isQuotaError } from "#lib/server/gatewayErrors.ts";
import { gateway, GatewayCallFailed, GatewayTimeout } from "#lib/server/gatewayServer.ts";
import type { ReviewContext } from "#lib/types/ChatToolReview.ts";
import { chatDecisionBody, decisionBody, type AskFields } from "./frame";
import { appConfig } from "#lib/server/appConfig.ts";

export type DecisionResult =
	| { ok: true; probability: number }
	| { ok: false; kind: "refusal" | "unreachable" | "malformed"; detail: string };

export function reviewTimeoutMs(): number {
	const s = Number(appConfig.AUTO_REVIEW_TIMEOUT_SECONDS);
	return (Number.isFinite(s) && s >= 1 ? s : 20) * 1000;
}

export async function askDecisionModel(args: {
	token: string;
	modelId: string;
	instructions: string;
	fields: AskFields;
	/** What the user asked and what the run did so far (ADR 0156); absent leaves the input as before. */
	context?: ReviewContext;
	timeoutMs?: number;
	/** A chat tool call (ADR 0147) is framed for a tool call, not a coding agent's action. */
	frame?: "agent" | "chat";
}): Promise<DecisionResult> {
	let answer: unknown;
	try {
		answer = await gateway.post<unknown>(
			args.token,
			"decisions",
			(args.frame === "chat" ? chatDecisionBody : decisionBody)(
				args.modelId,
				args.instructions,
				args.fields,
				args.context
			),
			{ timeoutMs: args.timeoutMs ?? reviewTimeoutMs() }
		);
	} catch (err) {
		if (err instanceof GatewayTimeout)
			return { ok: false, kind: "unreachable", detail: "timed out" };
		if (err instanceof GatewayCallFailed) {
			if (isQuotaError(err)) {
				return { ok: false, kind: "unreachable", detail: "the usage quota is used up" };
			}
			return { ok: false, kind: "unreachable", detail: `the gateway answered ${err.status}` };
		}
		return { ok: false, kind: "unreachable", detail: "the gateway could not be reached" };
	}
	const first = (answer as { answers?: unknown[] } | null)?.answers?.[0] as
		{ type?: string; probability?: unknown } | undefined;
	if (!first || typeof first !== "object") {
		return { ok: false, kind: "malformed", detail: "no answer" };
	}
	if (first.type === "refusal") return { ok: false, kind: "refusal", detail: "the model declined" };
	const p = first.probability;
	if (
		first.type !== "predicate" ||
		typeof p !== "number" ||
		!Number.isFinite(p) ||
		p < 0 ||
		p > 1
	) {
		return { ok: false, kind: "malformed", detail: "not a probability" };
	}
	return { ok: true, probability: p };
}
