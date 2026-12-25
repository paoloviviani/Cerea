/**
 * Schedules as a person manages them: create, read, edit, delete, history.
 * Every function is owner-scoped by `userId` — another person's id is a 404,
 * never a 403, so ids stay unguessable (the `codeDevices` rule).
 *
 * This file knows nothing about what a `target` is: it hands the input to the
 * executor for its kind (`executors.ts`) and stores what comes back.
 */

import { ObjectId } from "mongodb";
import { z } from "zod";
import { claimScheduleSlot, releaseScheduleSlot } from "./slots";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { getExecutor } from "./executors";
import { maxSchedulesPerUser } from "./limits";
import { earliest, isValidTimezone, nextOccurrence, validateRecurrence } from "./recurrence";
import {
	MAX_NAME_LENGTH,
	MAX_OCCURRENCES,
	MAX_PROMPT_LENGTH,
	SCHEDULE_KINDS,
	type PromptAuthor,
	type Schedule,
	type ScheduleCreator,
	type ScheduleRun,
	type ScheduleRunView,
	type ScheduleView,
} from "#lib/types/Schedule.ts";
import { ownerFilterValue, userIdOfOwner, writeOwnerKey } from "#lib/server/identity/personKey.ts";

export { MAX_NAME_LENGTH, MAX_OCCURRENCES, MAX_PROMPT_LENGTH };
/** This many `failed` runs in a row switch a schedule off (`scheduler.ts`). */
export const MAX_CONSECUTIVE_FAILURES = 3;
/** Extra checks runs may plan before the timetable fires or a person steps in (`again.ts`). */
export const MAX_EXTRA_RUNS_IN_A_ROW = 20;

export class ScheduleError extends Error {
	constructor(
		readonly status: 400 | 403 | 404 | 409,
		message: string,
		/** Set where the status alone does not say why. */
		readonly code?: "limit_reached"
	) {
		super(message);
		this.name = "ScheduleError";
	}
}

const occurrenceCap = z.number().int().min(1).max(MAX_OCCURRENCES).nullish();

/** The words a schedule switched off at its stopping criterion carries — shared
 * by the store's edit-time disable and the scheduler's fire-time and claim-time
 * ones (the store cannot import the scheduler: the scheduler imports the store). */
export function capReachedReason(maxOccurrences: number): string {
	return `Ran its ${maxOccurrences} scheduled occurrences and switched off.`;
}

const createSchema = z.object({
	name: z.string(),
	kind: z.enum(SCHEDULE_KINDS).default("agent"),
	target: z.unknown(),
	prompt: z.string(),
	recurrence: z.unknown(),
	timezone: z.string().default("UTC"),
	enabled: z.boolean().optional(),
	maxOccurrences: occurrenceCap,
});

const updateSchema = z
	.object({
		name: z.string(),
		target: z.unknown(),
		prompt: z.string(),
		recurrence: z.unknown(),
		timezone: z.string(),
		enabled: z.boolean(),
		maxOccurrences: occurrenceCap,
	})
	.partial();

function parseId(id: string): ObjectId {
	try {
		return new ObjectId(id);
	} catch {
		throw new ScheduleError(404, "No such schedule.");
	}
}

function checkName(raw: string): string {
	const name = raw.trim();
	if (!name) throw new ScheduleError(400, "Give the schedule a name.");
	if (name.length > MAX_NAME_LENGTH) {
		throw new ScheduleError(400, `The name can be at most ${MAX_NAME_LENGTH} characters.`);
	}
	return name;
}

function checkPrompt(raw: string): string {
	const prompt = raw.trim();
	if (!prompt) throw new ScheduleError(400, "Write the prompt the schedule sends.");
	if (prompt.length > MAX_PROMPT_LENGTH) {
		throw new ScheduleError(400, `The prompt can be at most ${MAX_PROMPT_LENGTH} characters.`);
	}
	return prompt;
}

function checkTimezone(timezone: string): string {
	if (!isValidTimezone(timezone)) throw new ScheduleError(400, "That is not a known timezone.");
	return timezone;
}

function checkRecurrence(input: unknown, timezone: string): Schedule["recurrence"] {
	const result = validateRecurrence(input, timezone);
	if (!result.ok) throw new ScheduleError(400, result.error);
	return result.recurrence;
}

async function checkTarget(
	kind: Schedule["kind"],
	target: unknown,
	userId: ObjectId,
	token?: string,
	current?: Record<string, unknown>
): Promise<Record<string, unknown>> {
	const executor = getExecutor(kind);
	if (!executor) throw new ScheduleError(400, `Nothing here can run "${kind}" schedules.`);
	const result = await executor.validateTarget(target, { userId, token, current });
	if (!result.ok) throw new ScheduleError(400, result.error);
	return result.target;
}

/** What stops this person having a schedule of the kind running yet (chat: no background grant), or nothing. */
async function checkPrecondition(kind: Schedule["kind"], userId: ObjectId): Promise<void> {
	const reason = await getExecutor(kind)?.precondition?.(userId);
	if (reason) throw new ScheduleError(409, reason);
}

/** `createdBy` comes from the caller, never from the body: the person's API
 * cannot claim an agent made a schedule, nor the reverse. */
export async function createSchedule(
	userId: ObjectId,
	body: unknown,
	options: { createdBy?: ScheduleCreator; token?: string; promptWrittenBy?: PromptAuthor } = {}
): Promise<Schedule> {
	const parsed = createSchema.safeParse(body);
	if (!parsed.success) throw new ScheduleError(400, "The schedule is missing a field.");
	const input = parsed.data;
	const cap = maxSchedulesPerUser();
	const name = checkName(input.name);
	const prompt = checkPrompt(input.prompt);
	const timezone = checkTimezone(input.timezone);
	const recurrence = checkRecurrence(input.recurrence, timezone);
	// A cheap early refusal, before anything calls outside; the atomic claim below is what holds the cap.
	if (
		(await collections.schedules.countDocuments({
			userId: await ownerFilterValue(userId),
		})) >= cap
	) {
		throw new ScheduleError(
			409,
			`You can have at most ${cap} schedules. Delete one first.`,
			"limit_reached"
		);
	}
	const target = await checkTarget(input.kind, input.target, userId, options.token);

	const now = new Date();
	const enabled = input.enabled ?? true;
	if (enabled) await checkPrecondition(input.kind, userId);
	const schedule: Schedule = {
		_id: new ObjectId(),
		userId: await writeOwnerKey(userId),
		kind: input.kind,
		name,
		target,
		prompt,
		recurrence,
		timezone,
		anchorAt: now,
		enabled,
		nextRunAt: enabled ? nextOccurrence(recurrence, timezone, now, now) : null,
		consecutiveFailures: 0,
		firedCount: 0,
		createdAt: now,
		updatedAt: now,
		...(input.maxOccurrences != null ? { maxOccurrences: input.maxOccurrences } : {}),
		...(options.createdBy ? { createdBy: options.createdBy } : {}),
		// Never from the body. A caller that does not say leaves it unstamped, which reads as "not known".
		...(options.promptWrittenBy ? { promptWrittenBy: options.promptWrittenBy } : {}),
	};
	// The slot is taken atomically, after validation so a refusal costs nothing, and given back if
	// the row does not land. A cap lowered below the count leaves rows alone and refuses new ones.
	if (!(await claimScheduleSlot(userId, cap))) {
		throw new ScheduleError(
			409,
			`You can have at most ${cap} schedules. Delete one first.`,
			"limit_reached"
		);
	}
	try {
		await collections.schedules.insertOne(schedule);
	} catch (err) {
		// An insert that threw after committing keeps its row, and so its slot.
		if (!(await collections.schedules.findOne({ _id: schedule._id }, { projection: { _id: 1 } }))) {
			await releaseScheduleSlot(userId);
		}
		throw err;
	}
	return schedule;
}

export async function getSchedule(userId: ObjectId, id: string): Promise<Schedule> {
	const schedule = await collections.schedules.findOne({
		_id: parseId(id),
		userId: await ownerFilterValue(userId),
	});
	if (!schedule) throw new ScheduleError(404, "No such schedule.");
	return schedule;
}

export async function listSchedules(userId: ObjectId): Promise<Schedule[]> {
	return collections.schedules
		.find({ userId: await ownerFilterValue(userId) })
		.sort({ createdAt: 1 })
		.toArray();
}

export async function updateSchedule(
	userId: ObjectId,
	id: string,
	body: unknown,
	options: UpdateOptions = {}
): Promise<Schedule> {
	// A planned check can be written while this reads and writes: then it starts again.
	for (let attempt = 0; attempt < 5; attempt++) {
		const updated = await updateOnce(userId, id, body, options);
		if (updated) return updated;
	}
	throw new ScheduleError(409, "The schedule was being changed. Try again.");
}

interface UpdateOptions {
	token?: string;
	promptWrittenBy?: PromptAuthor;
	/** An agent's change, not the user's: the count of extra checks in a row stands. */
	keepExtraRuns?: boolean;
}

/** One attempt: null when the row moved between the read and the write. */
async function updateOnce(
	userId: ObjectId,
	id: string,
	body: unknown,
	options: UpdateOptions
): Promise<Schedule | null> {
	const parsed = updateSchema.safeParse(body);
	if (!parsed.success) throw new ScheduleError(400, "The change is not valid.");
	const patch = parsed.data;
	const existing = await getSchedule(userId, id);
	const now = new Date();

	const set: Partial<Schedule> = { updatedAt: now };
	if (patch.name !== undefined) set.name = checkName(patch.name);
	const unset: Record<string, ""> = {};
	if (patch.prompt !== undefined) {
		set.prompt = checkPrompt(patch.prompt);
		// Saving the same text again does not change who wrote it (a form sends every field).
		if (set.prompt !== existing.prompt) {
			if (options.promptWrittenBy) set.promptWrittenBy = options.promptWrittenBy;
			else unset.promptWrittenBy = "";
		}
	}
	const timezone = patch.timezone !== undefined ? checkTimezone(patch.timezone) : existing.timezone;
	if (patch.timezone !== undefined) set.timezone = timezone;
	let timetableChanged = patch.timezone !== undefined && patch.timezone !== existing.timezone;
	if (patch.recurrence !== undefined) {
		set.recurrence = checkRecurrence(patch.recurrence, timezone);
		timetableChanged = true;
	} else if (timetableChanged) {
		// A zone change can turn a valid expression into one under the floor.
		checkRecurrence(existing.recurrence, timezone);
	}
	if (patch.target !== undefined) {
		set.target = await checkTarget(
			existing.kind,
			patch.target,
			userId,
			options.token,
			existing.target
		);
		set.consecutiveFailures = 0;
	}

	const enabled = patch.enabled ?? existing.enabled;
	const revived = patch.enabled === true && !existing.enabled;
	// The stopping criterion: absent leaves it as it is, `null` clears it, a
	// number sets it.
	if (patch.maxOccurrences === null) unset.maxOccurrences = "";
	else if (patch.maxOccurrences !== undefined) set.maxOccurrences = patch.maxOccurrences;
	const cap =
		patch.maxOccurrences === undefined
			? existing.maxOccurrences
			: (patch.maxOccurrences ?? undefined);
	const atCap = cap !== undefined && (existing.firedCount ?? 0) >= cap;
	// A planned check outlives an edit unless the edit switches off or changes the timetable.
	const retimed =
		(patch.timezone !== undefined && patch.timezone !== existing.timezone) ||
		(set.recurrence !== undefined &&
			JSON.stringify(set.recurrence) !== JSON.stringify(existing.recurrence));
	const kept = enabled && existing.enabled && !retimed ? existing.again : undefined;
	if (existing.again && !kept) unset.again = "";
	const capReached = enabled && atCap && !kept;
	if (existing.extraRuns && !options.keepExtraRuns) set.extraRuns = 0;
	// Switching off a schedule that switched itself off at its cap makes it the user's switch-off.
	if (
		patch.enabled === false &&
		!existing.enabled &&
		Object.keys(patch).length === 1 &&
		existing.maxOccurrences !== undefined &&
		existing.disabledReason === capReachedReason(existing.maxOccurrences)
	) {
		unset.disabledReason = "";
	}
	if (patch.enabled !== undefined) set.enabled = patch.enabled;
	if (revived || patch.target !== undefined) {
		// Switching it back on, or pointing it somewhere new, is a fresh start.
		set.consecutiveFailures = 0;
		if (existing.disabledReason && enabled && !capReached) unset.disabledReason = "";
	}
	if (timetableChanged) set.anchorAt = now;
	if (!enabled) set.nextRunAt = null;
	else if (
		timetableChanged ||
		revived ||
		existing.nextRunAt === null ||
		(kept && patch.maxOccurrences !== undefined)
	) {
		const recurrence = set.recurrence ?? existing.recurrence;
		const next = nextOccurrence(recurrence, timezone, now, set.anchorAt ?? existing.anchorAt);
		set.nextRunAt = !kept ? next : atCap ? kept.at : earliest(next, kept.at);
	}
	if (capReached) {
		// Already at its stopping criterion: switch it off here with the same
		// words the scheduler uses, so nothing is left to fire.
		set.enabled = false;
		set.nextRunAt = null;
		set.disabledReason = capReachedReason(cap);
	}

	// Switching a schedule on (or making it run again) needs what the kind needs of the person.
	if ((set.enabled ?? enabled) === true && (revived || patch.target !== undefined)) {
		await checkPrecondition(existing.kind, userId);
	}

	const updated = await collections.schedules.findOneAndUpdate(
		{
			_id: existing._id,
			userId: await ownerFilterValue(userId),
			updatedAt: existing.updatedAt,
			nextRunAt: existing.nextRunAt,
			"again.at": existing.again?.at ?? null,
		},
		{ $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
		{ returnDocument: "after" }
	);
	return updated;
}

/** Remove the schedule. Its run rows stay: they are the record of what ran. */
export async function deleteSchedule(
	userId: ObjectId,
	id: string,
	options: { token?: string } = {}
): Promise<void> {
	void options;
	const removed = await collections.schedules.findOneAndDelete({
		_id: parseId(id),
		userId: await ownerFilterValue(userId),
	});
	if (!removed) throw new ScheduleError(404, "No such schedule.");
	await releaseScheduleSlot(userId);
	// Whatever the kind kept for it (chat: the grant, when it was the last) goes with it.
	try {
		await getExecutor(removed.kind)?.afterDelete?.(removed);
	} catch (err) {
		logger.warn({ err, scheduleId: id }, "schedule_after_delete_failed");
	}
}

/** Newest first; `before` is the last run of the page already read. */
export async function listRuns(
	userId: ObjectId,
	id: string,
	limit = 50,
	before?: { firedAt: Date; id: ObjectId }
): Promise<ScheduleRun[]> {
	const scheduleId = parseId(id);
	return collections.scheduleRuns
		.find({
			scheduleId,
			userId: await ownerFilterValue(userId),
			...(before
				? {
						$or: [
							{ firedAt: { $lt: before.firedAt } },
							{ firedAt: before.firedAt, _id: { $lt: before.id } },
						],
					}
				: {}),
		})
		.sort({ firedAt: -1, _id: -1 })
		.limit(Math.min(Math.max(limit, 1), 200))
		.toArray();
}

export async function scheduleView(schedule: Schedule): Promise<ScheduleView> {
	const userId = await userIdOfOwner(schedule.userId);
	let targetLabel = "";
	try {
		if (!userId) throw new Error("no account");
		targetLabel =
			(await getExecutor(schedule.kind)?.describeTarget(schedule.target, {
				userId,
			})) ?? "";
	} catch {
		targetLabel = "";
	}
	// Derived from the grant as it is now, so a new login clears it without touching the schedule.
	let accessIssue: string | null = null;
	if (schedule.enabled && userId) {
		accessIssue =
			(await getExecutor(schedule.kind)
				?.accessIssue?.(userId)
				.catch(() => null)) ?? null;
	}
	return {
		id: schedule._id.toString(),
		kind: schedule.kind,
		name: schedule.name,
		target: schedule.target,
		targetLabel,
		prompt: schedule.prompt,
		recurrence: schedule.recurrence,
		timezone: schedule.timezone,
		enabled: schedule.enabled,
		...(schedule.disabledReason ? { disabledReason: schedule.disabledReason } : {}),
		...(accessIssue ? { accessIssue } : {}),
		nextRunAt: schedule.nextRunAt,
		...(schedule.enabled && schedule.again ? { again: schedule.again } : {}),
		...(schedule.maxOccurrences !== undefined ? { maxOccurrences: schedule.maxOccurrences } : {}),
		firedCount: schedule.firedCount ?? 0,
		...(schedule.lastRunAt ? { lastRunAt: schedule.lastRunAt } : {}),
		...(schedule.lastStatus ? { lastStatus: schedule.lastStatus } : {}),
		...(schedule.createdBy && schedule.createdBy.kind !== "person"
			? { createdBy: schedule.createdBy }
			: {}),
		createdAt: schedule.createdAt,
		updatedAt: schedule.updatedAt,
	};
}

export function runView(run: ScheduleRun): ScheduleRunView {
	return {
		id: run._id.toString(),
		scheduleId: run.scheduleId.toString(),
		scheduledFor: run.scheduledFor,
		firedAt: run.firedAt,
		status: run.status,
		trigger: run.trigger,
		...(run.detail ? { detail: run.detail } : {}),
		...(run.result ? { result: run.result } : {}),
	};
}
