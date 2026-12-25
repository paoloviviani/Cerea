/**
 * The one line a scheduled agent run puts before the person's prompt, so the
 * session knows it runs unattended and on a timetable:
 *
 *   [Scheduled run of "Nightly", every day at 02:00 (Europe/Rome); previous run 3 h ago; you can check again later or stop this schedule]
 *
 * Pure: the executor passes in what it knows. The name is the person's text, so
 * it is flattened to one line, capped and stripped of quotes and brackets: no
 * name can close the bracket or start a line of its own.
 */
import { recurrenceText } from "#lib/utils/scheduleFormat.ts";
import type { Recurrence } from "#lib/types/Schedule.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

const NAME_MAX = 80;

export function headerName(name: string): string {
	const flat = name
		.replace(/[[\]"\\]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return flat.length > NAME_MAX ? `${safeSlice(flat, 0, NAME_MAX - 1).trimEnd()}…` : flat;
}

/** "3 h ago", "2 days ago", "just now", or "none". */
export function relativeAgo(then: Date | null | undefined, now: Date): string {
	if (!then) return "none";
	const minutes = Math.max(0, Math.floor((now.getTime() - then.getTime()) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours} h ago`;
	return `${Math.floor(hours / 24)} days ago`;
}

/** What every run is told it can do, and that this one is a planned check when it is. */
function ownSchedule(extra: boolean | undefined, canCheckAgain = true): string {
	return (
		(extra ? "; this is an extra check an earlier run planned" : "") +
		(canCheckAgain
			? "; you can check again later or stop this schedule"
			: "; you can stop this schedule")
	);
}

/** The most of a note that reaches the next run; `again.ts` refuses a longer one. */
const NOTE_MAX = 1000;

/**
 * The note a run left for the next, on a line of its own after the prompt. It is flattened and its
 * brackets replaced, so no note can close the bracket or start a line.
 */
export function noteLine(note: string, writer: "assistant" | "agent"): string {
	const flat = note
		.replace(/\[/g, "(")
		.replace(/\]/g, ")")
		.replace(/[\s\p{Cc}]+/gu, " ")
		.trim();
	return `[Note from the previous run, written by the ${writer}: ${safeSlice(flat, 0, NOTE_MAX)}]`;
}

/** The header line and what follows it, off the front of a scheduled run's message. */
export const SCHEDULE_HEADER = /^\[Scheduled run of [^\n]*\]\n\n/;

export function scheduledRunHeader(input: {
	name: string;
	recurrence: Recurrence;
	timezone: string;
	previousRunAt: Date | null | undefined;
	now: Date;
	/** An extra check, not one of the timetable's. */
	extra?: boolean;
	/** Whether the computer's agent has the tool to plan one; absent reads as yes. */
	canCheckAgain?: boolean;
}): string {
	return (
		`[Scheduled run of "${headerName(input.name)}", ${lowerFirst(recurrenceText(input.recurrence))} ` +
		`(${headerName(input.timezone)}); previous run ${relativeAgo(input.previousRunAt, input.now)}` +
		`${ownSchedule(input.extra, input.canCheckAgain)}]`
	);
}

/** "Every day at 02:00" reads mid-sentence as "every day at 02:00". */
function lowerFirst(text: string): string {
	return text.charAt(0).toLowerCase() + text.slice(1);
}

/** "2026-10-08 09:00" in the schedule's own zone. */
export function runStamp(at: Date, timezone: string): string {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(at);
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
	return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

/**
 * The same line for a scheduled chat run, which says what an unattended turn
 * cannot do instead of what a coding session was granted. `python` says whether
 * the run can use a sandbox (the backend's `supportsUnattended`):
 *
 *   [Scheduled run of "Weekly news", every monday at 08:00 (Europe/Rome); previous run 7 days ago; unattended: no Python sandbox, tools that need approval are refused]
 */
export function scheduledChatHeader(input: {
	name: string;
	recurrence: Recurrence;
	timezone: string;
	previousRunAt: Date | null | undefined;
	now: Date;
	python: boolean;
	extra?: boolean;
}): string {
	return (
		`[Scheduled run of "${headerName(input.name)}", ${lowerFirst(recurrenceText(input.recurrence))} ` +
		`(${headerName(input.timezone)}); previous run ${relativeAgo(input.previousRunAt, input.now)}; ` +
		`unattended: nobody is watching, so ${input.python ? "" : "there is no Python sandbox and "}no question can be asked, ` +
		`and any tool that needs approval is refused${ownSchedule(input.extra)}]`
	);
}
