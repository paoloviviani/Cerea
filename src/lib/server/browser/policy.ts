/**
 * From an action's class to what Cerea does with it: allow it, ask the user, or refuse it.
 *
 * The classes map onto the Plan · Ask · Allow ceiling (ADR 0097) like this:
 *
 * | ceiling | read  | input   | commit                                  |
 * |---------|-------|---------|-----------------------------------------|
 * | plan    | allow | refuse  | refuse                                  |
 * | ask     | allow | allow   | ask                                     |
 * | allow   | allow | allow   | ask (commits ask even under Allow)      |
 *
 * A chat has no Plan mode; its tool-approval policy gives `ask` (manual) or `allow`
 * (always-allow). Commits ask under both, as the ADR says: Allow is for the user's own tools, a
 * purchase is not one. The administrator's site lists change that per site: a denied site refuses
 * everything on it (and leaving for it), an allow-listed site lets commits through without asking.
 * Opening another site is a read and never asks, so the deny list is what limits where the browser
 * goes. It is checked against the page's host, the host asked for and every other host the action
 * involves (`reaches`), not against where a site then redirects.
 * Nobody to ask (a scheduled run) refuses a commit that no allow-list covers.
 */

import { CLIPBOARD_REFUSAL, type Classification } from "./classifier";
import { decide as decideApproval, ceilingOf as approvalCeilingOf } from "../approval/decide";
import { matchesAny, type SiteRules } from "./siteRules";

export type Ceiling = "plan" | "ask" | "allow";
export type Verdict = "allow" | "ask" | "deny";

export interface Decision {
	verdict: Verdict;
	/** Why, in words the sub-agent can be told. */
	reason: string;
	/** Allowed without asking because an administrator allow-listed the site. */
	viaSiteRule?: boolean;
}

export interface DecideContext {
	classification: Classification;
	/** The host the action runs on. */
	currentHost?: string;
	rules: SiteRules;
	ceiling: Ceiling;
	/** Nobody is watching: an ask cannot be answered. */
	unattended?: boolean;
}

export function ceilingOf(policy: "always-allow" | "manual" | undefined): Ceiling {
	return approvalCeilingOf(policy);
}

/**
 * What the site lists and the action's own kind say, as the facts the one approval decision takes
 * (`approval/decide.ts` holds the table above): the refusals that hold whatever else is true, and
 * the host that governs a commit when an allow list covers it.
 */
export function decide(ctx: DecideContext): Decision {
	const { classification, currentHost, rules, ceiling } = ctx;
	const target = classification.targetHost;

	let refusal: string | undefined;
	// A non-web address (javascript:, file:, data:, blob:, ...) is never asked about and no list
	// covers it: the runtime refuses it too.
	if (classification.reason === "bad-url") {
		refusal = "Only http and https addresses may be opened.";
	} else if (classification.reason === "clipboard") {
		// Copy, cut and paste are never available, asked or not (the user's own clipboard).
		refusal = CLIPBOARD_REFUSAL;
	} else {
		const site = [target, currentHost, ...(classification.reaches ?? [])].find((host) =>
			matchesAny(host, rules.deny)
		);
		if (site) refusal = `${site} is on this deployment's list of sites the browser may not use.`;
	}
	// A commit's governing site is where it leads, when it leaves the page. A tab of the user's own,
	// and a file leaving the conversation for a site, are always asked about: no allow list covers them.
	const governing = target ?? currentHost;
	// A named, submitting or downloading control whose link leaves may still act on the page it is
	// on, so both sites have to be on the list.
	const alsoHere =
		["verb", "submit", "download"].includes(classification.reason ?? "") && target !== undefined;
	const allowedSite =
		classification.reason !== "user-tab" &&
		classification.reason !== "upload" &&
		(!alsoHere || matchesAny(currentHost, rules.allow)) &&
		matchesAny(governing, rules.allow)
			? governing
			: undefined;

	const d = decideApproval(
		ctx.unattended ? "scheduled" : "interactive",
		{
			tool: "browser",
			browser: {
				class: classification.class,
				...(refusal !== undefined ? { refusal } : {}),
				...(allowedSite !== undefined ? { allowedSite } : {}),
			},
		},
		{ policy: "manual", ceiling },
		{ approved: false }
	);
	switch (d.outcome) {
		case "run":
			return {
				verdict: "allow",
				reason: d.reason ?? "",
				...(d.viaSiteRule ? { viaSiteRule: true } : {}),
			};
		case "card":
			return { verdict: "ask", reason: d.reason ?? "" };
		case "refuse":
			return { verdict: "deny", reason: d.message };
		default:
			// The browser is never put to a reviewer.
			return { verdict: "ask", reason: "this action commits something" };
	}
}
