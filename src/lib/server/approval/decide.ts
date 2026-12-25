/**
 * The one approval decision (ADR 0154): "run, ask, review or refuse" for a tool call, from facts the
 * caller already holds. It is pure: no database, no network, no clock. What the answer asks for is
 * done by the caller: opening the card, parking the turn, putting the call to the reviewer
 * (`settleReview`, for `review`), and telling the model the run is unattended (the refusal's message).
 *
 * It holds the rules of ADR 0075 (the framework), 0123 (Allow is allow), 0131 (the browser asks only
 * for real effects), 0141 (code mode), 0143 (background tasks) and 0147 (read-only always runs, Ask,
 * Allow or Auto, scheduled runs never ask), and changes none of them. Where a place decided something
 * these ADRs do not say, the place keeps saying it, and the function takes it as a fact.
 * One such: creating a schedule follows the policy and the reviewer, but no grant for the
 * conversation covers it (`noStandingGrant`), and in a turn nobody started its card always confirms.
 *
 * | run kind    | a call that needs approval, after the reviewer (if any) sent it on          |
 * |-------------|------------------------------------------------------------------------------|
 * | interactive | a card, the turn parks                                                       |
 * | nestedCode  | a card, the code run waits on it                                             |
 * | subAgent    | a card through the parent turn when it has a relay, else refused             |
 * | background  | refused: the task ends `needs_user` with the tool named                      |
 * | scheduled   | refused, in words the model can act on; the turn goes on                      |
 *
 * An `agentSession` is a coding agent on a user's computer reaching its session's connectors (ADR
 * 0166 step 4). The machine has already decided whether the call needs the person (ADR 0107), so
 * nothing is asked here: a tool in the run's grant (`grants.approved`) runs, anything else is refused.
 */
import { unattendedRefusalText } from "#lib/server/textGeneration/builtinTools/unattendedRefusal.ts";

export type RunKind =
	"interactive" | "subAgent" | "background" | "scheduled" | "nestedCode" | "agentSession";
export type ToolApprovalPolicy = "always-allow" | "manual";
/** The browser's Plan · Ask · Allow ceiling (ADR 0097); a chat has no Plan. */
export type BrowserCeiling = "plan" | "ask" | "allow";

/** What a refusal to a sub-agent starts with; the card and the callers key off it. */
export const APPROVAL_REFUSAL_PREFIX = "This tool needs the person's approval";

export const notInGrantText = (tool: string): string =>
	`${tool} is not a tool this session is offered.`;

export const BROWSER_UNATTENDED_REASON =
	"This action needs the user's approval and nobody is here to give it.";
export const BROWSER_PLAN_REASON =
	"This browsing session is read-only (plan mode): it may look but not type or act.";

/** A helper that cannot ask: it reads this as a tool error and carries on. */
export function subAgentRefusalText(tool: string): string {
	return (
		`${APPROVAL_REFUSAL_PREFIX} (${tool}), and a sub-agent cannot ask for it. ` +
		"Do not retry it. Carry on with the other tools, or say in your answer that this step needs the person's approval."
	);
}

/** The managed browser's action, already classified (`browser/classifier.ts`) and checked against the site lists. */
export interface BrowserFacts {
	class: "read" | "input" | "commit";
	/**
	 * A refusal that holds whatever else is true: a non-web address, the user's clipboard, a site the
	 * administrator denied. The message is the caller's own words for it.
	 */
	refusal?: string;
	/**
	 * The host that governs a commit when an administrator's allow list covers it and it is not a tab of
	 * the user's own or a file leaving the conversation (which no list covers). Absent otherwise.
	 */
	allowedSite?: string;
}

export interface ToolFacts {
	/** The name the call is known by in messages: `server:tool` for a connector, the builtin's name otherwise. */
	tool: string;
	/** The tool keeps its own gate (the managed browser, ADR 0144): nothing here asks about it. */
	ownGate?: boolean;
	/** A tool only an app's page may call, which runs without the gate under any policy. */
	pageOnly?: boolean;
	/** The connector marks it read-only and not destructive (ADR 0147): it always runs. */
	readOnly?: boolean;
	/**
	 * Its card always confirms: no policy, grant or reviewer skips it (a schedule proposed in a turn
	 * nobody started, an image the admin asked about).
	 */
	alwaysConfirm?: boolean;
	/** A grant for the conversation never covers it: under Ask each call gets its own card (a schedule). */
	noStandingGrant?: true;
	/** The managed browser's own action: decided by class, site lists and ceiling, not by the policy. */
	browser?: BrowserFacts;
}

export interface ApprovalSettings {
	/** The gate: `manual` asks for writes, `always-allow` runs them. Under Auto it is `manual` with `reviewer` set. */
	policy: ToolApprovalPolicy;
	/** Auto (ADR 0147): a reviewer stands in front of the card. */
	reviewer?: boolean;
	/** A helper that may pause and ask through its parent turn's card (ADR 0147). */
	relay?: boolean;
	/** For the browser's own gate. Absent: derived from the policy (`manual` asks, `always-allow` allows). */
	ceiling?: BrowserCeiling;
}

export interface ApprovalGrants {
	/** This call's tool was already approved for the conversation. */
	approved: boolean;
}

/** What the caller does when the call needs an answer and nothing else settles it. */
export type Unanswered =
	{ outcome: "card"; reason?: string } | { outcome: "refuse"; message: string };

export type Decision =
	| { outcome: "run"; reason?: string; viaSiteRule?: true }
	| Unanswered
	/** Put the call to the reviewer; it allows (run) or sends it on (`otherwise`). It never refuses itself. */
	| { outcome: "review"; otherwise: Unanswered };

const RUN: Decision = { outcome: "run" };

export function ceilingOf(policy: ToolApprovalPolicy | undefined): BrowserCeiling {
	return policy === "always-allow" ? "allow" : "ask";
}

/** What becomes of a call that needs the person's answer, by who can give it. */
function unanswered(
	runKind: RunKind,
	tool: string,
	settings: Pick<ApprovalSettings, "relay">
): Unanswered {
	switch (runKind) {
		case "scheduled":
			return { outcome: "refuse", message: unattendedRefusalText(tool) };
		case "background":
			return { outcome: "refuse", message: subAgentRefusalText(tool) };
		case "subAgent":
			return settings.relay
				? { outcome: "card" }
				: { outcome: "refuse", message: subAgentRefusalText(tool) };
		default:
			return { outcome: "card" };
	}
}

function decideBrowser(runKind: RunKind, b: BrowserFacts, settings: ApprovalSettings): Decision {
	if (b.refusal !== undefined) return { outcome: "refuse", message: b.refusal };
	if (b.class === "read") return { outcome: "run", reason: "reading" };
	const ceiling = settings.ceiling ?? ceilingOf(settings.policy);
	if (ceiling === "plan") return { outcome: "refuse", message: BROWSER_PLAN_REASON };
	if (b.class === "input") return { outcome: "run", reason: "typing" };
	// A commit: asks under Ask and under Allow alike (Allow is for the user's own tools, a purchase is not one).
	if (b.allowedSite !== undefined) {
		return { outcome: "run", reason: `${b.allowedSite} is on the allowed list`, viaSiteRule: true };
	}
	if (runKind === "scheduled") return { outcome: "refuse", message: BROWSER_UNATTENDED_REASON };
	return { outcome: "card", reason: "this action commits something" };
}

export function decide(
	runKind: RunKind,
	tool: ToolFacts,
	settings: ApprovalSettings,
	grants: ApprovalGrants
): Decision {
	if (runKind === "agentSession") {
		return grants.approved ? RUN : { outcome: "refuse", message: notInGrantText(tool.tool) };
	}
	if (tool.browser) return decideBrowser(runKind, tool.browser, settings);
	if (tool.ownGate || tool.pageOnly) return RUN;
	let reviewable = false;
	if (!tool.alwaysConfirm) {
		// Allow is allow (0123); a granted tool is granted; a read-only tool always runs (0147).
		const granted = grants.approved && !tool.noStandingGrant;
		if (settings.policy === "always-allow" || granted || tool.readOnly) return RUN;
		reviewable = settings.reviewer === true;
	}
	const otherwise = unanswered(runKind, tool.tool, settings);
	return reviewable ? { outcome: "review", otherwise } : otherwise;
}

/** Whether a call the gate does not itself ask about may use a tool: Allow, or already granted. The checks a builtin repeats after the gate cleared it. */
export function clearedToUse(policy: ToolApprovalPolicy | undefined, granted: boolean): boolean {
	return policy === "always-allow" || granted;
}

// -- the policy and grants a run is given -------------------------------------------------------------

/**
 * The person's own policy for a turn: the chat's override wins, then their setting, then `manual`
 * (ADR 0075). Settings hold the default; a chat holds per-chat state.
 */
export function resolvePolicy(
	override: ToolApprovalPolicy | undefined,
	setting: ToolApprovalPolicy | undefined | null
): ToolApprovalPolicy {
	return override ?? setting ?? "manual";
}

/**
 * The policy and the grants a turn sees. A scheduled run in `ask` mode has nobody to ask and no grant
 * is an approval for it: the policy is manual and nothing is pre-approved, so every tool that needs
 * approval is refused. In `allow` mode, for a chat woken by a finished agent session (`parkApprovals`,
 * which follows the chat's own policy: a card) and for any other turn, they are what the person's own
 * settings and the chat say.
 */
export function effectiveApproval(input: {
	scheduledRun?: { permissionMode: "ask" | "allow"; parkApprovals?: true };
	policy: ToolApprovalPolicy;
	approvedTools: readonly string[];
}): { policy: ToolApprovalPolicy; approvedTools: Set<string> } {
	if (
		input.scheduledRun &&
		!input.scheduledRun.parkApprovals &&
		input.scheduledRun.permissionMode !== "allow"
	) {
		return { policy: "manual", approvedTools: new Set() };
	}
	return { policy: input.policy, approvedTools: new Set(input.approvedTools) };
}

export type SchedulePermission = "ask" | "allow";

/** The loosest mode a policy allows a schedule (ADR 0147: never looser than the person's own policy). */
export function scheduleCeiling(policy: ToolApprovalPolicy): SchedulePermission {
	return policy === "always-allow" ? "allow" : "ask";
}

/** `requested` no looser than the policy allows; absent takes the policy's own mode. */
export function clampSchedulePermission(
	requested: SchedulePermission | undefined,
	policy: ToolApprovalPolicy
): SchedulePermission {
	const ceiling = scheduleCeiling(policy);
	if (!requested) return ceiling;
	return requested === "allow" && ceiling === "ask" ? "ask" : requested;
}
