import { describe, it, expect } from "vitest";
import type { ToolReviewer } from "#lib/types/ChatToolReview.ts";
import {
	agentRows,
	alwaysConfirms,
	browserRows,
	browserRowName,
	expectedBrowser,
	expectedOutcome,
	mainChatRows,
	rowName,
	type BrowserOutcome,
	type BrowserRow,
	type Outcome,
	type Row,
} from "./decisionTable";
import {
	APPROVAL_REFUSAL_PREFIX,
	clampSchedulePermission,
	clearedToUse,
	decide,
	effectiveApproval,
	resolvePolicy,
	scheduleCeiling,
	type ToolFacts,
} from "./decide";
import { settleReview } from "./settle";

/** `decide()` itself against the same table the real code paths answer. */

function factsOf(row: Row): ToolFacts {
	return {
		tool: `gitlab:${row.tool}`,
		...(row.tool === "ownGate" ? { ownGate: true } : {}),
		...(row.tool === "readOnly" ? { readOnly: true } : {}),
		...(alwaysConfirms(row) ? { alwaysConfirm: true } : {}),
		...(row.tool === "schedule" || row.tool === "scheduleNobody"
			? { noStandingGrant: true as const }
			: {}),
	};
}

async function observe(row: Row): Promise<{ outcome: Outcome; reviewed: boolean }> {
	let reviewed = false;
	const reviewer: ToolReviewer = {
		review: async () => {
			reviewed = true;
			if (row.reviewer === "throws") throw new Error("down");
			return row.reviewer === "allow"
				? { allow: true, reason: "ok" }
				: { allow: false, reason: "not sure" };
		},
	};
	const decision = decide(
		row.runKind,
		factsOf(row),
		{ policy: row.policy, reviewer: row.reviewer !== "none", relay: row.relay },
		{ approved: row.granted }
	);
	const settled = await settleReview(
		decision,
		{ tool: `gitlab:${row.tool}`, args: {} },
		row.reviewer === "none" ? undefined : reviewer
	);
	let outcome: Outcome;
	if (settled.outcome === "run") outcome = "run";
	else if (settled.outcome === "card") outcome = "card";
	else if (settled.message.includes("this run is unattended")) outcome = "refused: unattended";
	else if (settled.message.includes("a sub-agent cannot ask")) {
		outcome = "refused: a sub-agent cannot ask";
	} else throw new Error(`a refusal in no known words: ${settled.message}`);
	return { outcome, reviewed };
}

describe("decide(), row by row: the main chat's loop", () => {
	it.each(mainChatRows.map((row) => [rowName(row), row] as const))("%s", async (_n, row) => {
		expect(await observe(row)).toEqual(expectedOutcome(row));
	});
});

describe("decide(), row by row: a helper's gate", () => {
	it.each(agentRows.map((row) => [rowName(row), row] as const))("%s", async (_n, row) => {
		expect(await observe(row)).toEqual(expectedOutcome(row));
	});
});

function observeBrowser(row: BrowserRow): BrowserOutcome {
	const refusal =
		row.reason === "bad-url" || row.reason === "clipboard"
			? "no"
			: row.site === "denied-here" || row.site === "denied-target"
				? "denied"
				: undefined;
	const allowedSite =
		row.cls === "commit" &&
		row.site === "allow-listed" &&
		row.reason !== "user-tab" &&
		row.reason !== "upload"
			? "allowed.test"
			: undefined;
	const d = decide(
		row.unattended ? "scheduled" : "interactive",
		{
			tool: "browser",
			browser: {
				class: row.cls,
				...(refusal ? { refusal } : {}),
				...(allowedSite ? { allowedSite } : {}),
			},
		},
		{ policy: "manual", ceiling: row.ceiling },
		{ approved: false }
	);
	if (d.outcome === "review") throw new Error("the browser is never reviewed");
	return d.outcome === "run" ? "run" : d.outcome === "card" ? "card" : "refuse";
}

describe("decide(), row by row: the browser", () => {
	it.each(browserRows.map((row) => [browserRowName(row), row] as const))("%s", (_n, row) => {
		expect(observeBrowser(row)).toBe(expectedBrowser(row));
	});
});

describe("the review step", () => {
	const ask = { tool: "gitlab:write", args: { a: 1 } };
	const sendsOn = { review: async () => ({ allow: false as const, reason: "x" }) };

	it("hands the caller's ask to the reviewer unchanged, context included", async () => {
		const seen: unknown[] = [];
		const withContext = {
			...ask,
			context: {
				userWords: "do it",
				requestsKnown: false,
				targets: null,
				agentDid: null,
				modelPrompts: null,
			},
		};
		const decision = decide(
			"interactive",
			{ tool: "t" },
			{ policy: "manual", reviewer: true },
			{
				approved: false,
			}
		);
		await settleReview(
			decision,
			withContext,
			{ review: async (a) => (seen.push(a), { allow: true, reason: "ok" }) },
			{ signal: new AbortController().signal }
		);
		expect(seen).toEqual([withContext]);
	});

	it("is never asked about a decision that is not a review, and leaves it as it was", async () => {
		const run = decide(
			"interactive",
			{ tool: "t", readOnly: true },
			{ policy: "manual", reviewer: true },
			{
				approved: false,
			}
		);
		const reviewer = { review: async () => Promise.reject(new Error("must not be called")) };
		expect(await settleReview(run, ask, reviewer)).toEqual({ outcome: "run" });
	});

	it("reports a failing reviewer and falls back, never to run", async () => {
		const errors: unknown[] = [];
		const decision = decide(
			"scheduled",
			{ tool: "t" },
			{ policy: "manual", reviewer: true },
			{
				approved: false,
			}
		);
		const settled = await settleReview(
			decision,
			ask,
			{ review: async () => Promise.reject(new Error("down")) },
			{ onError: (e) => errors.push(e) }
		);
		expect(settled.outcome).toBe("refuse");
		expect(errors).toHaveLength(1);
		expect((await settleReview(decision, ask, sendsOn)).outcome).toBe("refuse");
	});
});

describe("the refusal words", () => {
	it("a helper's refusal starts with the prefix the card and the tasks key off", () => {
		const d = decide("background", { tool: "srv:do" }, { policy: "manual" }, { approved: false });
		expect(d).toMatchObject({ outcome: "refuse" });
		expect(d.outcome === "refuse" && d.message.startsWith(APPROVAL_REFUSAL_PREFIX)).toBe(true);
	});
});

describe("the policy and grants a run is given", () => {
	it("takes the chat's override, then the setting, then manual", () => {
		expect(resolvePolicy("always-allow", "manual")).toBe("always-allow");
		expect(resolvePolicy(undefined, "always-allow")).toBe("always-allow");
		expect(resolvePolicy(undefined, null)).toBe("manual");
	});

	it("gives a scheduled run in Ask mode manual and no grants, and every other turn its own", () => {
		const base = { policy: "always-allow" as const, approvedTools: ["a:b"] };
		expect(effectiveApproval({ ...base, scheduledRun: { permissionMode: "ask" } })).toEqual({
			policy: "manual",
			approvedTools: new Set(),
		});
		for (const scheduledRun of [
			{ permissionMode: "allow" as const },
			{ permissionMode: "ask" as const, parkApprovals: true as const },
			undefined,
		]) {
			expect(effectiveApproval({ ...base, scheduledRun })).toEqual({
				policy: "always-allow",
				approvedTools: new Set(["a:b"]),
			});
		}
	});

	it("never makes a schedule looser than the person's own policy", () => {
		expect(scheduleCeiling("manual")).toBe("ask");
		expect(scheduleCeiling("always-allow")).toBe("allow");
		expect(clampSchedulePermission("allow", "manual")).toBe("ask");
		expect(clampSchedulePermission("allow", "always-allow")).toBe("allow");
		expect(clampSchedulePermission("ask", "always-allow")).toBe("ask");
		expect(clampSchedulePermission(undefined, "always-allow")).toBe("allow");
		expect(clampSchedulePermission(undefined, "manual")).toBe("ask");
	});

	it("clears a tool for use under Allow or a grant, and nothing else", () => {
		expect(clearedToUse("always-allow", false)).toBe(true);
		expect(clearedToUse("manual", true)).toBe(true);
		expect(clearedToUse("manual", false)).toBe(false);
		expect(clearedToUse(undefined, false)).toBe(false);
	});
});
