/**
 * The table behind ADR 0154's "table-driven test": every combination of run kind, tool facts,
 * settings and grants that the approval decision distinguishes, and what each must come to.
 *
 * `expectedOutcome` is written from the rules (ADR 0075, 0123, 0141, 0143, 0147), not from any
 * implementation. Each enforcement point's own spec drives its real code path through these rows
 * (the main chat's `executeToolCalls`, the sub-agent's gate), and the spec of `decide()` drives the
 * function itself, so all of them answer the same table.
 */

export type RunKind = "interactive" | "subAgent" | "background" | "scheduled" | "nestedCode";
export type ToolKind =
	| "plain" // a connector tool with no hint
	| "readOnly" // a connector tool marked read-only (and not destructive)
	| "readOnlyDestructive" // marked both: counts as a write
	| "ownGate" // the managed browser, which keeps its own gate (ADR 0144)
	| "schedule" // creating a schedule: follows the policy and reviewer, never a grant
	| "scheduleNobody" // the same in a turn nobody started: a card that always confirms
	| "imageAsk"; // "Ask before generating images": always confirms unless granted for the conversation
export type Policy = "manual" | "always-allow";
export type ReviewerKind = "none" | "allow" | "escalate" | "throws";

export interface Row {
	runKind: RunKind;
	tool: ToolKind;
	policy: Policy;
	granted: boolean;
	reviewer: ReviewerKind;
	/** A sub-agent that may ask through its parent turn's card (ADR 0147). Only meaningful for `subAgent`. */
	relay: boolean;
}

export type Outcome = "run" | "card" | "refused: unattended" | "refused: a sub-agent cannot ask";

export interface Expected {
	outcome: Outcome;
	/** The reviewer is put the call. */
	reviewed: boolean;
}

const MAIN_KINDS: RunKind[] = ["interactive", "nestedCode", "scheduled"];
const AGENT_KINDS: RunKind[] = ["subAgent", "background", "scheduled"];
const TOOLS_MAIN: ToolKind[] = [
	"plain",
	"readOnly",
	"readOnlyDestructive",
	"ownGate",
	"schedule",
	"scheduleNobody",
	"imageAsk",
];
// A sub-agent only ever runs connector calls through this gate (builtins have their own checks).
const TOOLS_AGENT: ToolKind[] = ["plain", "readOnly", "readOnlyDestructive", "ownGate"];
const POLICIES: Policy[] = ["manual", "always-allow"];
const REVIEWERS: ReviewerKind[] = ["none", "allow", "escalate", "throws"];

function product(kinds: RunKind[], tools: ToolKind[]): Row[] {
	const rows: Row[] = [];
	for (const runKind of kinds)
		for (const tool of tools)
			for (const policy of POLICIES)
				for (const granted of [false, true])
					for (const reviewer of REVIEWERS)
						for (const relay of runKind === "subAgent" ? [false, true] : [false])
							rows.push({ runKind, tool, policy, granted, reviewer, relay });
	return rows;
}

/** Rows for the main chat's loop (a model's call, a code run's call, a scheduled chat's call). */
export const mainChatRows: Row[] = product(MAIN_KINDS, TOOLS_MAIN);
/** Rows for a helper's gate (a sub-agent, a background task, a scheduled run's helper). */
export const agentRows: Row[] = product(AGENT_KINDS, TOOLS_AGENT);

/** Whether the row's call is one a card always confirms. */
export function alwaysConfirms(row: Pick<Row, "tool" | "granted">): boolean {
	return row.tool === "scheduleNobody" || (row.tool === "imageAsk" && !row.granted);
}

export function expectedOutcome(row: Row): Expected {
	if (row.tool === "ownGate") return { outcome: "run", reviewed: false };
	let needsApproval: boolean;
	let reviewable: boolean;
	if (alwaysConfirms(row)) {
		// Cards that always confirm skip the policy, the grants and the reviewer (ADR 0147).
		needsApproval = true;
		reviewable = false;
	} else {
		// A grant for the conversation never covers a schedule: under Ask each one is confirmed.
		const granted = row.granted && row.tool !== "schedule";
		needsApproval = row.policy === "manual" && !granted && row.tool !== "readOnly";
		reviewable = needsApproval && row.reviewer !== "none";
	}
	if (!needsApproval) return { outcome: "run", reviewed: false };
	if (reviewable && row.reviewer === "allow") return { outcome: "run", reviewed: true };
	// The reviewer only ever allows or sends on (it never refuses), and a failing one sends on.
	const reviewed = reviewable;
	if (row.runKind === "scheduled") return { outcome: "refused: unattended", reviewed };
	if ((row.runKind === "subAgent" && !row.relay) || row.runKind === "background") {
		return { outcome: "refused: a sub-agent cannot ask", reviewed };
	}
	return { outcome: "card", reviewed };
}

export function rowName(row: Row): string {
	return [
		row.runKind,
		row.tool,
		row.policy,
		row.granted ? "granted" : "not granted",
		`reviewer ${row.reviewer}`,
		...(row.runKind === "subAgent" ? [row.relay ? "relay" : "no relay"] : []),
	].join(" · ");
}

// -- the managed browser's own gate (ADR 0131, 0144) -------------------------------------------------

export type BrowserClass = "read" | "input" | "commit";
export type BrowserReason = "none" | "bad-url" | "clipboard" | "user-tab" | "upload";
export type BrowserSite = "neutral" | "allow-listed" | "denied-here" | "denied-target";
export type BrowserCeiling = "plan" | "ask" | "allow";

export interface BrowserRow {
	cls: BrowserClass;
	reason: BrowserReason;
	site: BrowserSite;
	ceiling: BrowserCeiling;
	unattended: boolean;
}

export type BrowserOutcome = "run" | "card" | "refuse";

export const browserRows: BrowserRow[] = (() => {
	const rows: BrowserRow[] = [];
	for (const cls of ["read", "input", "commit"] as const)
		for (const reason of ["none", "bad-url", "clipboard", "user-tab", "upload"] as const)
			for (const site of ["neutral", "allow-listed", "denied-here", "denied-target"] as const)
				for (const ceiling of ["plan", "ask", "allow"] as const)
					for (const unattended of [false, true])
						rows.push({ cls, reason, site, ceiling, unattended });
	return rows;
})();

/** From the browser's table (policy.ts): what an action's class comes to, from the rules. */
export function expectedBrowser(row: BrowserRow): BrowserOutcome {
	// A non-web address and the user's clipboard are refused whatever else is true.
	if (row.reason === "bad-url" || row.reason === "clipboard") return "refuse";
	// A site the administrator denied refuses everything on it, and leaving for it.
	if (row.site === "denied-here" || row.site === "denied-target") return "refuse";
	if (row.cls === "read") return "run";
	if (row.ceiling === "plan") return "refuse";
	if (row.cls === "input") return "run";
	// A commit: an allow-listed site lets it through, except a tab of the user's own and an upload.
	if (row.site === "allow-listed" && row.reason !== "user-tab" && row.reason !== "upload") {
		return "run";
	}
	// Nobody to ask: refused, never a card.
	return row.unattended ? "refuse" : "card";
}

export function browserRowName(row: BrowserRow): string {
	return [
		row.cls,
		`reason ${row.reason}`,
		`site ${row.site}`,
		row.ceiling,
		row.unattended ? "unattended" : "attended",
	].join(" · ");
}
