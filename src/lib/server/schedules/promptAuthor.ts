/**
 * Whether a schedule's prompt is the user's own words (ADR 0156 part 1).
 *
 * `promptWrittenBy` is stamped on every create and every update that changes the prompt, so it is
 * the answer when present. Rows from before the field existed have none; the conservative reading
 * is used for them: a person's words only when no model can have written the text. A coding agent
 * may rewrite the prompt of any `agent` schedule on its own computer (`machineCalls.ts`
 * `deviceSchedule`), so an old `agent` row is never trusted. A `chat` schedule can only have been
 * written by the person (the API) or by the assistant at creation, which `createdBy` records, so an
 * old `chat` row counts when its `createdBy` is absent or a person.
 */
import type { Schedule } from "#lib/types/Schedule.ts";

/** Who wrote a prompt that is not a person's: the chat assistant or a coding agent. An old row with no
 * stamp that was made by the assistant (`createdBy`) is the assistant's; any other is an agent's. */
export function promptWriterOf(
	schedule: Pick<Schedule, "createdBy" | "promptWrittenBy">
): "chat" | "agent" {
	if (schedule.promptWrittenBy === "chat" || schedule.promptWrittenBy === "agent") {
		return schedule.promptWrittenBy;
	}
	return schedule.createdBy?.kind === "chat" ? "chat" : "agent";
}

export function promptIsPersons(
	schedule: Pick<Schedule, "kind" | "createdBy" | "promptWrittenBy">
): boolean {
	if (schedule.promptWrittenBy) return schedule.promptWrittenBy === "person";
	return schedule.kind === "chat" && (!schedule.createdBy || schedule.createdBy.kind === "person");
}
