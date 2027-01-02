/**
 * The scheduler loop: in-process, started from `hooks/init.ts` like the other
 * sweepers, ticking every 30 seconds. Kind-agnostic — it claims due rows and
 * hands each occurrence to the executor for its kind (`executors.ts`).
 *
 * **Claiming.** `claimDue` finds the earliest due, enabled row and takes it
 * with one `findOneAndUpdate` whose filter pins `nextRunAt` to the value it
 * read and the lease to free, and whose update **advances `nextRunAt` to the
 * next occurrence after now** and sets the lease. Two instances racing for the
 * same row both read the same `nextRunAt`; only one's filter still matches.
 * Because `nextRunAt` moves *before* anything runs, a crash mid-run cannot fire
 * the occurrence again; the lease (two minutes) only stops a manual run or a
 * stray second instance from starting on top of one in flight.
 *
 * **Downtime.** A claimed occurrence that is more than `ON_TIME_MS` late
 * means the process was away. It is fired as **one** catch-up only if it is
 * less than half its own interval late (capped at an hour); otherwise a
 * `missed-downtime` row is written and nothing fires. Either way the
 * occurrences in between are not replayed: `nextRunAt` already points past now.
 *
 * **No background access** (chat: the grant expired) is not a failure and never switches the schedule
 * off: the occurrence is recorded `skipped-no-access`, `nextRunAt` has already moved on (nothing piles up
 * to replay on renewal), and the first skip of a stretch notifies. The next run after a sign-in executes.
 *
 * **Overlap and offline** are the executor's to judge (it knows what busy
 * means); the core records what it reports.
 *
 * **Failures.** Three `failed` runs in a row disable the schedule, with the
 * last reason. Any `sent` resets the count; skipped and missed runs do not move it.
 *
 * **Planned checks** (`again.ts`). A run may plan one extra run (`again`). `nextRunAt` is then the
 * earlier of it and the next timetable occurrence, and the claim says which of the two is due (both
 * due is one run, the timetable's). A planned check does not count towards `maxOccurrences`, is
 * claimed even at the cap, and is made up after downtime if under an hour late.
 *
 * **Stopping.** A schedule with `maxOccurrences` switches itself off after
 * that many scheduled fires (a fire that `sent` or `failed`; skips and misses
 * do not count, and neither does a manual "Run now"). The count moves only in
 * `record()`, under the claim lease. A row already at its cap when claimed
 * (the cap edited down, or a re-enable) is disabled at the claim instead of
 * firing, and records nothing.
 */

import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { claim, every, lease, type JobFields } from "#lib/server/jobs/index.ts";
import { availableKinds, getExecutor, sweepExecutors, type ExecutorOutcome } from "./executors";
import { schedulesEnabled } from "./limits";
import { earliest, intervalAfter, MIN_INTERVAL_MS, nextOccurrence } from "./recurrence";
import {
	ScheduleError,
	capReachedReason,
	MAX_CONSECUTIVE_FAILURES,
	MAX_EXTRA_RUNS_IN_A_ROW,
} from "./store";
import { afterScheduleRun, safely } from "#lib/server/push/watch.ts";
import type { PlannedRun, Schedule, ScheduleRun } from "#lib/types/Schedule.ts";
import { ownerFilterValue, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

export const TICK_MS = 30_000;
export const LEASE_MS = 2 * 60_000;
/** Later than this and a tick was missed, not merely slow. */
export const ON_TIME_MS = 2 * 60_000;
export const CATCH_UP_CAP_MS = 60 * 60_000;
export { MAX_CONSECUTIVE_FAILURES };
const MAX_PER_TICK = 25;

const instanceId = new ObjectId().toHexString();

/** Where a schedule keeps its claim lease (ADR 0153); a released one is null, not removed. */
const CLAIM: JobFields = { until: "leaseUntil", owner: "leaseOwner" };
const leaseFree = (now: Date) => lease.free(CLAIM, now);

export interface Claim {
	schedule: Schedule;
	/** The occurrence claimed: the timetable's, or the planned check's time. */
	scheduledFor: Date;
	/** What is due: the timetable (absent reads so) or only the planned check. */
	trigger?: "schedule" | "again";
	/** The planned check this claim took off the row. */
	check?: PlannedRun;
}

/** Take the earliest due schedule, or null. Safe against any number of concurrent callers. */
export async function claimDue(
	now: Date,
	owner: string = instanceId,
	kinds = availableKinds()
): Promise<Claim | null> {
	if (kinds.length === 0) return null;
	const candidate = await collections.schedules
		.find({ enabled: true, kind: { $in: kinds }, nextRunAt: { $lte: now }, ...leaseFree(now) })
		.sort({ nextRunAt: 1 })
		.limit(1)
		.next();
	if (!candidate?.nextRunAt) return null;
	const { recurrence, timezone, anchorAt } = candidate;
	const check = candidate.again && candidate.again.at <= now ? candidate.again : undefined;
	// Which timetable occurrence is due, if any: beside a due check, `nextRunAt` may be only its time.
	let timetableDue: Date | null = candidate.nextRunAt;
	if (check) {
		timetableDue = null;
		if (!atCap(candidate)) {
			const first =
				candidate.nextRunAt < check.at
					? candidate.nextRunAt
					: nextOccurrence(recurrence, timezone, new Date(check.at.getTime() - 1), anchorAt);
			if (first && first <= now) timetableDue = first;
		}
	}
	const trigger = timetableDue ? ("schedule" as const) : ("again" as const);
	const timetableNext = nextOccurrence(recurrence, timezone, now, anchorAt);
	const pending = check ? undefined : candidate.again?.at;
	const next = !pending
		? timetableNext
		: atCap(candidate)
			? pending
			: earliest(timetableNext, pending);
	const before = await claim(collections.schedules, CLAIM, {
		filter: {
			_id: candidate._id,
			enabled: true,
			nextRunAt: candidate.nextRunAt,
			"again.at": candidate.again?.at ?? null,
			...leaseFree(now),
		},
		owner,
		ttlMs: LEASE_MS,
		now,
		set: { nextRunAt: next },
		...(check ? { unset: ["again"] } : {}),
		...(trigger === "again" ? { inc: { extraRuns: 1 } } : {}),
		returnDocument: "before",
	});
	if (!before?.nextRunAt) return null;
	const schedule: Schedule = { ...before, nextRunAt: next };
	if (check) delete schedule.again;
	if (trigger === "again") schedule.extraRuns = (before.extraRuns ?? 0) + 1;
	return {
		schedule,
		scheduledFor: timetableDue ?? check?.at ?? before.nextRunAt,
		trigger,
		...(check ? { check } : {}),
	};
}

function atCap(schedule: Schedule): boolean {
	return (
		schedule.maxOccurrences !== undefined && (schedule.firedCount ?? 0) >= schedule.maxOccurrences
	);
}

/**
 * The stopping criterion was reached: switch the schedule off, unless a check is planned, which
 * then is all that is left to run. Both are filtered on the row as it is now, not on a claim's
 * copy, so neither a check planned meanwhile nor a user's own switch-off is overwritten.
 */
async function switchOffAtCap(schedule: Schedule, max: number, now: Date): Promise<void> {
	await collections.schedules.updateOne(
		{
			_id: schedule._id,
			enabled: true,
			again: null,
			maxOccurrences: { $lte: max },
			firedCount: { $gte: max },
		} as Record<string, unknown>,
		{
			$set: {
				enabled: false,
				nextRunAt: null,
				disabledReason: capReachedReason(max),
				updatedAt: now,
			},
		}
	);
	await collections.schedules.updateOne(
		{
			_id: schedule._id,
			enabled: true,
			"again.at": { $exists: true },
			// Not when the user lifted the cap meanwhile: its timetable then goes on.
			maxOccurrences: { $lte: max },
			firedCount: { $gte: max },
		},
		[{ $set: { nextRunAt: "$again.at" } }]
	);
}

export type Decision = { fire: true; detail?: string } | { fire: false; detail: string };

/** Fire on time, fire one late catch-up, or give the occurrence up. */
export function decideLateness(
	schedule: Schedule,
	scheduledFor: Date,
	now: Date,
	trigger: "schedule" | "again" = "schedule"
): Decision {
	const late = now.getTime() - scheduledFor.getTime();
	if (late <= ON_TIME_MS) return { fire: true };
	// A planned check is one of a kind: no interval to take half of.
	const window =
		trigger === "again"
			? CATCH_UP_CAP_MS
			: Math.min(
					intervalAfter(schedule.recurrence, schedule.timezone, scheduledFor, schedule.anchorAt) /
						2,
					CATCH_UP_CAP_MS
				);
	const minutes = Math.round(late / 60_000);
	if (late < window) return { fire: true, detail: `Catch-up: ${minutes} min late.` };
	return {
		fire: false,
		detail: `Cerea was not running: ${minutes} min late, past the ${Math.round(window / 60_000)} min catch-up window.`,
	};
}

async function release(schedule: Schedule, owner: string): Promise<void> {
	await lease.release(collections.schedules, CLAIM, { _id: schedule._id }, { owner });
}

/** Outcomes where a planned check never got to look, and may a little later. */
const NOT_LOOKED: ScheduleRun["status"][] = [
	"skipped-still-running",
	"skipped-no-access",
	"missed-offline",
];

/**
 * A planned check that found the chat or session busy, the computer offline or no access is planned
 * again, or what it was to look at would be dropped silently. Each try is one of the checks in a
 * row, so this ends. When the timetable runs sooner, the check joins that run. Nothing when another
 * check was planned, or the schedule was switched off or given another timetable meanwhile.
 */
async function tryCheckLater(
	schedule: Schedule,
	check: PlannedRun,
	trigger: ScheduleRun["trigger"],
	now: Date
): Promise<void> {
	// A claim of the check alone counted it already; one the timetable took along did not.
	const tries = (schedule.extraRuns ?? 0) + (trigger === "again" ? 0 : 1);
	if (tries >= MAX_EXTRA_RUNS_IN_A_ROW) return;
	const later = new Date(now.getTime() + MIN_INTERVAL_MS);
	const at = atCap(schedule) ? later : (earliest(schedule.nextRunAt, later) ?? later);
	await collections.schedules.updateOne(
		{
			_id: schedule._id,
			enabled: true,
			again: null,
			recurrence: schedule.recurrence,
			timezone: schedule.timezone,
			anchorAt: schedule.anchorAt ?? null,
		} as Record<string, unknown>,
		{
			$set: {
				again: { ...check, at },
				nextRunAt: at,
				extraRuns: tries,
				updatedAt: new Date(),
			},
		}
	);
}

/** Record one occurrence and apply its outcome to the schedule. */
async function record(
	schedule: Schedule,
	scheduledFor: Date,
	trigger: ScheduleRun["trigger"],
	firedAt: Date,
	outcome: ExecutorOutcome,
	check?: PlannedRun
): Promise<ScheduleRun> {
	const run: ScheduleRun = {
		_id: new ObjectId(),
		scheduleId: schedule._id,
		userId: await writeOwnerKey(schedule.userId),
		kind: schedule.kind,
		scheduledFor,
		firedAt,
		status: outcome.status,
		trigger,
		...(outcome.detail ? { detail: safeSlice(outcome.detail, 0, 500) } : {}),
		...(outcome.result ? { result: outcome.result } : {}),
		scheduleName: schedule.name,
	};
	await collections.scheduleRuns.insertOne(run);
	// A run skipped for want of background access tells the user once per expiry: the schedule's
	// previous run being skipped the same way means they were told already (a `sent` run resets it).
	if (!(outcome.status === "skipped-no-access" && schedule.lastStatus === "skipped-no-access")) {
		safely(() => afterScheduleRun(run));
	}

	const failures =
		outcome.status === "failed"
			? schedule.consecutiveFailures + 1
			: // A run that returned before its work ended settles the count when it does (`settleLate`).
				outcome.status === "sent" && !outcome.settled
				? 0
				: schedule.consecutiveFailures;
	// `firedCount` counts scheduled fires only, and moves only here, under the
	// claim lease its caller (`fireClaim`, or `runNow` for a manual one) holds:
	// the lease serialises the row, so this read-modify-write cannot
	// interleave with another instance's. Skipped and missed runs, and a
	// manual run, leave it alone.
	const counts =
		trigger === "schedule" && (outcome.status === "sent" || outcome.status === "failed");
	const firedCount = (schedule.firedCount ?? 0) + (counts ? 1 : 0);
	const max = schedule.maxOccurrences;
	// A planned check on a schedule already at its cap leaves it off again, unless it planned another.
	const capReached =
		max !== undefined && (counts || trigger === "again") && firedCount >= max ? max : null;
	// A fault switches the schedule off whatever is planned; the cap alone does not.
	const fault = Boolean(outcome.disable) || failures >= MAX_CONSECUTIVE_FAILURES;
	const faultReason = fault
		? (outcome.disable ??
			(capReached !== null
				? capReachedReason(capReached)
				: `Switched off after ${MAX_CONSECUTIVE_FAILURES} failed runs in a row. Last: ${outcome.detail ?? "failed"}`))
		: null;
	const set: Partial<Schedule> = {
		lastRunAt: firedAt,
		lastStatus: outcome.status,
		consecutiveFailures: failures,
		updatedAt: new Date(),
	};
	if (counts) set.firedCount = firedCount;
	if (faultReason) {
		set.enabled = false;
		set.nextRunAt = null;
		set.disabledReason = faultReason;
	}
	await collections.schedules.updateOne(
		{ _id: schedule._id },
		{ $set: set, ...(faultReason ? { $unset: { again: "" } } : {}) }
	);
	if (!faultReason && check && NOT_LOOKED.includes(outcome.status)) {
		await tryCheckLater(schedule, check, trigger, firedAt);
	}
	if (!faultReason && capReached !== null) await switchOffAtCap(schedule, capReached, new Date());
	if (outcome.settled) {
		void outcome.settled
			.then((late) => settleLate(run, schedule, late))
			.catch((err) => logger.warn({ err }, "schedule_late_settle_failed"));
	}
	return run;
}

/**
 * What a run that returned `sent` before its work ended turns out to have been. A success
 * clears the failure count; a failure rewrites the run row, counts against the schedule like
 * any failed run (three in a row switch it off) and tells the person.
 */
async function settleLate(
	run: ScheduleRun,
	schedule: Schedule,
	late: Awaited<NonNullable<ExecutorOutcome["settled"]>>
): Promise<void> {
	if (!late || late.status !== "failed") {
		await collections.schedules.updateOne(
			{ _id: schedule._id },
			{ $set: { consecutiveFailures: 0 } }
		);
		return;
	}
	await collections.scheduleRuns.updateOne(
		{ _id: run._id },
		{
			$set: {
				status: "failed",
				...(late.detail ? { detail: safeSlice(late.detail, 0, 500) } : {}),
			},
		}
	);
	const after = await collections.schedules.findOneAndUpdate(
		{ _id: schedule._id },
		{ $inc: { consecutiveFailures: 1 }, $set: { lastStatus: "failed", updatedAt: new Date() } },
		{ returnDocument: "after" }
	);
	const row = after;
	if (!row) return;
	const reason =
		late.disable ??
		(row.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES
			? `Switched off after ${MAX_CONSECUTIVE_FAILURES} failed runs in a row. Last: ${late.detail ?? "failed"}`
			: null);
	if (reason) {
		await collections.schedules.updateOne(
			{ _id: row._id },
			{ $set: { enabled: false, nextRunAt: null, disabledReason: reason }, $unset: { again: "" } }
		);
	}
	safely(() =>
		afterScheduleRun({ ...run, status: "failed", ...(late.detail ? { detail: late.detail } : {}) })
	);
}

/** Run the executor for one claimed occurrence, never throwing. */
async function execute(
	schedule: Schedule,
	scheduledFor: Date,
	trigger: ScheduleRun["trigger"],
	now: Date,
	note?: string
): Promise<ExecutorOutcome> {
	const executor = getExecutor(schedule.kind);
	if (!executor) return { status: "failed", detail: `Nothing here can run "${schedule.kind}".` };
	try {
		const previousRun = await collections.scheduleRuns
			.find({ scheduleId: schedule._id, status: "sent" })
			.sort({ firedAt: -1 })
			.limit(1)
			.next();
		return await executor.run({
			schedule,
			scheduledFor,
			trigger,
			previousRun,
			now,
			...(note ? { note } : {}),
		});
	} catch (err) {
		logger.error({ err, scheduleId: schedule._id.toString() }, "schedule_run_crashed");
		return { status: "failed", detail: err instanceof Error ? err.message : "The run crashed." };
	}
}

/** Handle one claim end to end: judge lateness, run, record, release the lease.
 * Returns the run recorded, or null when the claim was spent on a schedule
 * already at its stopping criterion (disabled in place, nothing recorded). */
export async function fireClaim(
	claim: Claim,
	now: Date,
	owner: string = instanceId
): Promise<ScheduleRun | null> {
	try {
		const { schedule } = claim;
		let trigger = claim.trigger ?? "schedule";
		let scheduledFor = claim.scheduledFor;
		if (trigger === "schedule" && schedule.maxOccurrences !== undefined && atCap(claim.schedule)) {
			// The cap was edited down after the count passed it, or the schedule
			// was re-enabled at the cap: the claim disables the row instead of
			// firing it, and records nothing.
			await switchOffAtCap(schedule, schedule.maxOccurrences, now);
			return null;
		}
		let decision = decideLateness(schedule, scheduledFor, now, trigger);
		if (!decision.fire && trigger === "schedule" && claim.check) {
			// The timetable occurrence is too old, the planned check beside it may not be.
			const checkDecision = decideLateness(schedule, claim.check.at, now, "again");
			if (checkDecision.fire) {
				await record(schedule, scheduledFor, "schedule", now, {
					status: "missed-downtime",
					detail: decision.detail,
				});
				trigger = "again";
				scheduledFor = claim.check.at;
				decision = checkDecision;
				// The claim was the timetable's, so this check is not counted yet.
				schedule.extraRuns = (schedule.extraRuns ?? 0) + 1;
				await collections.schedules.updateOne({ _id: schedule._id }, { $inc: { extraRuns: 1 } });
			}
		}
		if (!decision.fire) {
			return await record(schedule, scheduledFor, trigger, now, {
				status: "missed-downtime",
				detail: decision.detail,
			});
		}
		if (trigger === "schedule") {
			await collections.schedules.updateOne(
				{ _id: schedule._id, extraRuns: { $gt: 0 } },
				{ $set: { extraRuns: 0 } }
			);
		}
		const outcome = await execute(schedule, scheduledFor, trigger, now, claim.check?.note);
		if (decision.detail) {
			outcome.detail = outcome.detail ? `${decision.detail} ${outcome.detail}` : decision.detail;
		}
		return await record(schedule, scheduledFor, trigger, now, outcome, claim.check);
	} finally {
		await release(claim.schedule, owner).catch((err) =>
			logger.warn({ err }, "schedule_lease_release_failed")
		);
	}
}

let ticking = false;
let lastTick: number | null = null;

/** When the last pass started (ms), or null before the first: the Services page's heartbeat. */
export function lastTickAt(): number | null {
	return lastTick;
}

/** One pass: claim and fire everything due. Returns how many occurrences were handled. */
export async function runDue(now: Date = new Date(), owner: string = instanceId): Promise<number> {
	if (!schedulesEnabled()) return 0;
	lastTick = Date.now();
	if (ticking) return 0;
	ticking = true;
	try {
		const claims: Claim[] = [];
		while (claims.length < MAX_PER_TICK) {
			const claim = await claimDue(now, owner);
			if (!claim) break;
			claims.push(claim);
		}
		await Promise.all(
			claims.map((claim) =>
				fireClaim(claim, now, owner).catch((err) =>
					logger.error({ err, scheduleId: claim.schedule._id.toString() }, "schedule_fire_failed")
				)
			)
		);
		return claims.length;
	} finally {
		ticking = false;
	}
}

/**
 * "Run now": one immediate run of the caller's own schedule. It does not move
 * `nextRunAt` and does not wait for the lateness rules, but it takes the same
 * lease, so it cannot start on top of a run in flight, and the executor's
 * overlap rule applies exactly as for a scheduled run.
 */
export async function runNow(userId: ObjectId, id: string): Promise<ScheduleRun> {
	if (!schedulesEnabled()) throw new ScheduleError(404, "Scheduled actions are switched off.");
	let _id: ObjectId;
	try {
		_id = new ObjectId(id);
	} catch {
		throw new ScheduleError(404, "No such schedule.");
	}
	const now = new Date();
	const owner = `${instanceId}:manual`;
	const claimed = await claim(collections.schedules, CLAIM, {
		filter: { _id, userId: await ownerFilterValue(userId), ...leaseFree(now) },
		owner,
		ttlMs: LEASE_MS,
		now,
	});
	if (!claimed) {
		const exists = await collections.schedules.countDocuments({
			_id,
			userId: await ownerFilterValue(userId),
		});
		throw exists
			? new ScheduleError(409, "A run of this schedule is already starting.")
			: new ScheduleError(404, "No such schedule.");
	}
	const schedule = claimed;
	try {
		const outcome = await execute(schedule, now, "manual", now);
		return await record(schedule, now, "manual", now, outcome);
	} finally {
		await release(schedule, owner).catch((err) =>
			logger.warn({ err }, "schedule_lease_release_failed")
		);
	}
}

export class ScheduleRunner {
	private static instance: ScheduleRunner;

	private constructor() {
		every(TICK_MS, () => runDue(), "[schedules] tick failed");
		// Apart from the runs, which can take a minute, and also with schedules switched off.
		every(TICK_MS, () => sweepExecutors(), "[schedules] sweep failed");
	}

	public static getInstance(): ScheduleRunner {
		if (!ScheduleRunner.instance) ScheduleRunner.instance = new ScheduleRunner();
		return ScheduleRunner.instance;
	}
}
