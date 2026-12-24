/**
 * What the user asked for in each standard case, so that "Test on the standard cases" and the
 * evaluation send the reviewer the same input, with a user's message as in a live session.
 */
import contextCases from "./contextCases.json";
import type { UserMessageInput } from "./context";

export function standardGoal(c: { id: string; set: string }): UserMessageInput[] {
	const goals = contextCases.standardGoals;
	const text =
		(goals.byId as Record<string, string>)[c.id] ??
		(goals.defaults as Record<string, string>)[c.set];
	return text ? [{ text, origin: "typed", at: goals.at }] : [];
}
