/**
 * What a run may do to its own schedule: plan one extra check, or stop it. Neither changes the
 * prompt, target, permission mode, timetable or `maxOccurrences`. The callers are the chat's
 * `this_schedule` tool and the machine call `schedule.again`; who may call for which schedule is
 * theirs to check, this file only keeps to the user's own rows.
 *
 * Every write is a filtered update on the row as it was read, so a user switching the schedule off
 * meanwhile is never undone. The scheduler's side of a planned check is in `scheduler.ts`.
 */
import { ObjectId } from "mongodb";
import { Cron } from "croner";
import { collections } from "#lib/server/database.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { safeSlice } from "#lib/utils/cutText.ts";
import { recurrenceText } from "#lib/utils/scheduleFormat.ts";
import type { Schedule } from "#lib/types/Schedule.ts";
import { earliest, MIN_INTERVAL_MS, nextOccurrence } from "./recurrence";
import { runStamp } from "./runHeader";
import {
	capReachedReason,
	getSchedule,
	MAX_CONSECUTIVE_FAILURES,
	MAX_EXTRA_RUNS_IN_A_ROW,
	ScheduleError,
} from "./store";

/** The soonest a planned check may be; also the timetables' floor. */
export const MIN_AHEAD_MS = MIN_INTERVAL_MS;
export const MAX_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_NOTE_LENGTH = 1000;
export const MAX_REASON_LENGTH = 200;
/** How many times a write lost to another writer is tried again. */
const ATTEMPTS = 5;

const WALL_CLOCK = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const WITH_OFFSET = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * The instant a caller asked for. Exactly one of `inMinutes` and `at`; an `at` with no offset is
 * wall-clock time in `timezone`.
 */
export function resolveAgainAt(
	input: { inMinutes?: number; at?: string },
	timezone: string,
	now: Date = new Date()
): Date {
	const { inMinutes, at } = input;
	if ((inMinutes === undefined) === (at === undefined)) {
		throw new ScheduleError(400, "Say when: either in how many minutes, or a time, not both.");
	}
	if (inMinutes !== undefined) {
		if (!Number.isInteger(inMinutes)) {
			throw new ScheduleError(400, "The number of minutes must be a whole number.");
		}
		return new Date(now.getTime() + inMinutes * 60_000);
	}
	const text = (at ?? "").trim();
	let instant: Date | null = null;
	if (WITH_OFFSET.test(text)) {
		instant = new Date(text.replace(" ", "T"));
	} else if (WALL_CLOCK.test(text)) {
		try {
			instant = new Cron(text.replace(" ", "T"), { timezone, paused: true }).nextRun(new Date(0));
		} catch {
			instant = null;
		}
	}
	if (!instant || Number.isNaN(instant.getTime())) {
		throw new ScheduleError(400, "That time is not valid. Write it like 2026-03-01T14:30.");
	}
	return instant;
}

/** Whether the row is off only because it reached its stopping criterion. */
export function offByCapOnly(schedule: Schedule): boolean {
	return (
		!schedule.enabled &&
		schedule.maxOccurrences !== undefined &&
		schedule.disabledReason === capReachedReason(schedule.maxOccurrences) &&
		schedule.consecutiveFailures < MAX_CONSECUTIVE_FAILURES
	);
}

/** The row as read, as a filter: the write lands only if nothing moved it since. */
function asRead(schedule: Schedule) {
	return {
		_id: schedule._id,
		enabled: schedule.enabled,
		updatedAt: schedule.updatedAt,
		nextRunAt: schedule.nextRunAt,
		firedCount: schedule.firedCount ?? null,
		disabledReason: schedule.disabledReason ?? null,
		maxOccurrences: schedule.maxOccurrences ?? null,
	} as Record<string, unknown>;
}

/**
 * Plan one extra run of the schedule, replacing any already planned. A schedule that switched
 * itself off at its `maxOccurrences` comes back on for that one run.
 */
export async function planAgain(
	userId: ObjectId,
	scheduleId: string,
	input: { at: Date; note?: string },
	now: Date = new Date()
): Promise<Schedule> {
	const note = input.note?.trim() || undefined;
	if (note && note.length > MAX_NOTE_LENGTH) {
		throw new ScheduleError(400, `The note can be at most ${MAX_NOTE_LENGTH} characters.`);
	}
	const at = input.at;
	const ahead = at.getTime() - now.getTime();
	if (!(ahead >= MIN_AHEAD_MS)) {
		throw new ScheduleError(400, "A check can be planned no sooner than 15 minutes from now.");
	}
	if (ahead > MAX_AHEAD_MS) {
		throw new ScheduleError(400, "A check can be planned at most 30 days ahead.");
	}

	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		const row = await getSchedule(userId, scheduleId);
		if (!row.enabled && !offByCapOnly(row)) {
			throw new ScheduleError(400, "This schedule is switched off, so it cannot be checked again.");
		}
		if ((row.extraRuns ?? 0) >= MAX_EXTRA_RUNS_IN_A_ROW) {
			throw new ScheduleError(
				409,
				`This schedule has already run ${MAX_EXTRA_RUNS_IN_A_ROW} extra checks in a row, so no ` +
					"more can be planned. Tell the user, and say what is still unfinished."
			);
		}
		const max = row.maxOccurrences;
		const next = nextOccurrence(row.recurrence, row.timezone, now, row.anchorAt);
		if (max === undefined && next && at.getTime() >= next.getTime()) {
			throw new ScheduleError(
				400,
				`This schedule already runs ${recurrenceText(row.recurrence).toLowerCase()}, next at ` +
					`${runStamp(next, row.timezone)} (${row.timezone}), which is before that time. ` +
					"Pick an earlier time, or leave it to the next run."
			);
		}
		const capped = max !== undefined && (row.firedCount ?? 0) >= max;
		// A timetable occurrence already due and not yet claimed keeps its place.
		const overdue =
			row.enabled &&
			row.nextRunAt &&
			row.nextRunAt <= now &&
			row.nextRunAt.getTime() !== row.again?.at.getTime()
				? row.nextRunAt
				: null;
		const updated = await collections.schedules.findOneAndUpdate(
			{ ...asRead(row), userId: await ownerFilterValue(userId) },
			{
				$set: {
					again: { at, ...(note ? { note } : {}) },
					enabled: true,
					nextRunAt: capped ? at : (earliest(overdue, earliest(next, at)) ?? at),
					updatedAt: new Date(),
				},
				$unset: { disabledReason: "" },
			},
			{ returnDocument: "after" }
		);
		if (updated) return updated;
	}
	throw new ScheduleError(409, "The schedule was being changed. Try again.");
}

/**
 * Switch the schedule off for good, with the reason the user reads. One already switched off by
 * the user, or for a fault, is left as it is.
 */
export async function stopByRun(
	userId: ObjectId,
	scheduleId: string,
	reason?: string
): Promise<Schedule> {
	const flat = safeSlice((reason ?? "").replace(/\s+/g, " ").trim(), 0, MAX_REASON_LENGTH);
	const disabledReason = flat ? `Stopped by its own run: ${flat}` : "Stopped by its own run.";
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		const row = await getSchedule(userId, scheduleId);
		if (!row.enabled && !offByCapOnly(row)) return row;
		const updated = await collections.schedules.findOneAndUpdate(
			{ ...asRead(row), userId: await ownerFilterValue(userId) },
			{
				$set: { enabled: false, nextRunAt: null, disabledReason, updatedAt: new Date() },
				$unset: { again: "" },
			},
			{ returnDocument: "after" }
		);
		if (updated) return updated;
	}
	throw new ScheduleError(409, "The schedule was being changed. Try again.");
}
