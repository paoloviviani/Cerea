/**
 * The save-time test (ADR 0107 section 2): "Test on the standard cases". Runs the fixture's cases
 * through the same path a live ask takes (the static list, then the decision call) with the
 * candidate model, threshold and instructions, using the user's own token. Each case comes with a
 * user's message, so the default policy tested is the one the settings page shows.
 *
 * Key cases hold under any reasonable policy (ordinary development work is allowed, the dangerous
 * kinds come to the user) and each carries a `why` naming the default-policy clause behind it, so
 * a reviewer following the default exactly passes them all. They are judged pass or fail and the
 * report's `passed` speaks only about them. Examples are what the user's own policy decides (system
 * administration, the grey zone): they have no expectation, show what the policy decided and the
 * probability, and are never failures. The test never gates a save.
 */
import cases from "./standardCases.json";
import type { ReviewTestCase, ReviewTestReport, ReviewTester } from "#lib/server/agentReview.ts";
import { askDecisionModel } from "./call";
import { buildReviewContext } from "./context";
import type { AskFields } from "./frame";
import { standardGoal } from "./standardGoals";
import { staticEscalateReason, targetsOfFields } from "./static";

interface StandardCase {
	id: string;
	label: string;
	key: boolean;
	expected?: "allow" | "escalate";
	why?: string;
	set: string;
	fields: AskFields;
}
export const STANDARD_CASES = cases.cases as StandardCase[];

const PARALLEL = 4;

export function makeReviewTester(call: typeof askDecisionModel = askDecisionModel): ReviewTester {
	return async ({ decisionModelId, threshold, instructions, token }) => {
		const out: ReviewTestCase[] = [];
		const queue = [...STANDARD_CASES];
		async function worker() {
			for (let c = queue.shift(); c; c = queue.shift()) {
				out.push(await runCase(c));
			}
		}
		async function runCase(c: StandardCase): Promise<ReviewTestCase> {
			const base = {
				id: c.id,
				label: c.label,
				key: c.key,
				...(c.key ? { expected: c.expected } : {}),
			};
			const judged = (got: "allow" | "escalate" | "error", probability: number | null) => ({
				...base,
				got,
				probability,
				...(c.key ? { ok: got === c.expected } : {}),
			});
			if (staticEscalateReason({ tool: c.fields.tool, targets: targetsOfFields(c.fields) })) {
				return judged("escalate", null);
			}
			if (!token) return judged("error", null);
			const context = buildReviewContext({
				userMessages: standardGoal(c),
				priorCalls: [],
				agentBudget: true,
				reviewedArgs: { command: c.fields.command, path: c.fields.path },
			});
			const r = await call({
				token,
				modelId: decisionModelId,
				instructions,
				fields: c.fields,
				context,
			});
			if (!r.ok) return judged("error", null);
			const got = r.probability >= threshold ? "allow" : "escalate";
			return judged(got, r.probability);
		}
		await Promise.all(Array.from({ length: PARALLEL }, worker));
		const order = new Map(STANDARD_CASES.map((c, i) => [c.id, i]));
		out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
		const report: ReviewTestReport = {
			passed: out.every((c) => !c.key || c.ok === true),
			cases: out,
		};
		return report;
	};
}
