/**
 * The executor registry: the one seam between the scheduler core and
 * whatever a schedule actually does.
 *
 * **The contract.** An executor is a plain object, registered once at boot
 * with `registerExecutor`:
 *
 * ```ts
 * registerExecutor({
 *   kind: "agent",                                  // a `ScheduleKind`
 *   available?: () => boolean,                      // false: the core leaves its rows alone
 *   validateTarget(target, { userId }),             // -> { ok: true, target } | { ok: false, error }
 *   describeTarget(target, { userId }),             // -> the short label a list shows
 *   run({ schedule, scheduledFor, trigger, previousRun, now }),  // -> an `ExecutorOutcome`
 * });
 * ```
 *
 * - `validateTarget` is the only thing that ever reads a person's `target`
 *   input. It checks it against what the **caller owns** (the core cannot:
 *   it does not know what a target is), and returns the normalised target
 *   that is stored. Called on create and on every edit that touches it.
 * - `describeTarget` turns a stored target into text. It must be cheap and
 *   must not throw; it runs once per row of a list.
 * - `run` does the work for one occurrence and **returns** what happened; it
 *   throws only for a bug (the core records that as `failed`). The outcome's
 *   `status` is one of the run statuses: `sent`, `skipped-still-running`
 *   (the executor found the previous run's output still busy — the core
 *   passes `previousRun`, the last `sent` row, with its result link),
 *   `missed-offline`, `failed`. `disable` switches the schedule off with that
 *   reason (a revoked machine). The core alone counts consecutive failures
 *   and disables at three; and alone decides downtime catch-up, leases and
 *   `nextRunAt`.
 * - `result` is the link the history shows from the run (agent: the session).
 *
 * **Preconditions (optional).** A kind whose runs need something of the person
 * that only they can give (chat: a background grant, because a run has no signed-in session)
 * sets `precondition(userId)`: the store calls it before a schedule is created enabled or
 * switched on, and a message back refuses that with those words.
 *
 * The core never imports an executor. A new kind is **one new file that calls
 * `registerExecutor` plus its import in `hooks/init.ts`**: a "chat" runner
 * needs nothing else (`ScheduleKind` already reserves the word).
 */

import type {
	Schedule,
	ScheduleKind,
	ScheduleRun,
	ScheduleRunResult,
	ScheduleRunStatus,
} from "#lib/types/Schedule.ts";
import type { ObjectId } from "mongodb";

export interface ExecutorCaller {
	userId: ObjectId;
	/** The caller's own session token, when this call has one (an API request does, a scheduler tick does not). */
	token?: string;
	/** The stored target an edit replaces, so what the edit leaves out can stay as it was. */
	current?: Record<string, unknown>;
}

export type TargetCheck =
	{ ok: true; target: Record<string, unknown> } | { ok: false; error: string };

export interface ExecutorRunContext {
	schedule: Schedule;
	/** The occurrence this run stands for. */
	scheduledFor: Date;
	/** `again`: an extra check an earlier run planned. */
	trigger: "schedule" | "manual" | "again";
	/** The note that run left for this one. */
	note?: string;
	/** The last run of this schedule that was `sent`, with its result link. */
	previousRun: ScheduleRun | null;
	now: Date;
}

export interface ExecutorOutcome {
	status: ScheduleRunStatus;
	detail?: string;
	result?: ScheduleRunResult;
	/** Switch the schedule off, with a reason the person will read. */
	disable?: string;
	/**
	 * For a run that returned before its work ended: settles with what happened at the
	 * end. Only a failure matters, and the core then corrects the run row, feeds the
	 * consecutive-failure count and applies `disable` / `dropCredential`; undefined is fine.
	 */
	settled?: Promise<Pick<ExecutorOutcome, "status" | "detail" | "disable"> | undefined>;
}

export interface ScheduleExecutor {
	kind: ScheduleKind;
	available?: () => boolean;
	validateTarget(target: unknown, caller: ExecutorCaller): Promise<TargetCheck>;
	describeTarget(target: Record<string, unknown>, caller: ExecutorCaller): Promise<string>;
	run(context: ExecutorRunContext): Promise<ExecutorOutcome>;
	/** A reason the person cannot have a schedule of this kind running yet, in words they read; null when they can. */
	precondition?(userId: ObjectId): Promise<string | null>;
	/** Upkeep of the kind's own, called on every tick of the scheduler's loop. */
	sweep?(now: Date): Promise<void>;
	/**
	 * A warning for an enabled schedule that cannot run right now for want of what `precondition` asks
	 * (chat: the background grant expired); null when fine. Derived on every read, never stored, so it
	 * goes by itself the moment the person fixes it. The schedule stays enabled and its runs are skipped.
	 */
	accessIssue?(userId: ObjectId): Promise<string | null>;
}

const executors = new Map<ScheduleKind, ScheduleExecutor>();

export function registerExecutor(executor: ScheduleExecutor): void {
	executors.set(executor.kind, executor);
}

/** The executor for a kind, or null: an unknown kind is refused, never guessed. */
export function getExecutor(kind: string): ScheduleExecutor | null {
	return executors.get(kind as ScheduleKind) ?? null;
}

/** The kinds the scheduler may fire right now. */
export function availableKinds(): ScheduleKind[] {
	return [...executors.values()].filter((e) => !e.available || e.available()).map((e) => e.kind);
}

/** Every executor's own upkeep. */
export async function sweepExecutors(now = new Date()): Promise<void> {
	for (const executor of executors.values()) await executor.sweep?.(now);
}

/** For tests: forget every registration. */
export function _clearExecutors(): void {
	executors.clear();
}
