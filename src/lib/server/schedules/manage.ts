/**
 * What a user does with their schedules, for the web's routes and `/api/v3` alike: who may see
 * which kind, the preview and background access. The checks of a schedule's fields are the
 * store's; a `ScheduleError` is left to each caller to answer its own way.
 */

import { error } from "@sveltejs/kit";
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { isGatewayPreset } from "#lib/server/identity/gatewayLogin.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import type { Schedule, ScheduleRun } from "#lib/types/Schedule.ts";
import { assertKindVisible, type SchedulesAccess } from "./api";
import {
	disableChatSchedules,
	hasGrant,
	newGrantGeneration,
	scheduleGrantUsable,
	stopScheduleUse,
} from "./grants";
import {
	describeRecurrence,
	isValidTimezone,
	nextOccurrences,
	validateRecurrence,
} from "./recurrence";
import { runNow } from "./scheduler";
import {
	createSchedule,
	deleteSchedule,
	getSchedule,
	listSchedules,
	updateSchedule,
} from "./store";

export async function visibleSchedules(access: SchedulesAccess): Promise<Schedule[]> {
	const rows = await listSchedules(access.userId);
	return rows.filter((row) => access.agents || row.kind !== "agent");
}

export async function visibleSchedule(access: SchedulesAccess, id: string): Promise<Schedule> {
	const schedule = await getSchedule(access.userId, id);
	assertKindVisible(schedule, access);
	return schedule;
}

/**
 * `token` is the caller's own: it checks which models and projects a chat schedule may name. Its runs
 * use the user's background access.
 */
export async function createFor(
	access: SchedulesAccess,
	body: unknown,
	token: string | undefined
): Promise<Schedule> {
	// The kind defaults to "agent" in the store (every body before chat had none).
	const kind = (body as { kind?: unknown } | null)?.kind ?? "agent";
	if (kind === "agent" && !access.agents) error(404, "Coding agents are not turned on here.");
	return createSchedule(access.userId, body, { token, promptWrittenBy: "person" });
}

export async function updateFor(
	access: SchedulesAccess,
	id: string,
	body: unknown,
	token: string | undefined
): Promise<Schedule> {
	await visibleSchedule(access, id);
	// Switching a chat schedule on may need a new key, made with this session's token.
	return updateSchedule(access.userId, id, body, { token, promptWrittenBy: "person" });
}

export async function deleteFor(
	access: SchedulesAccess,
	id: string,
	token: string | undefined
): Promise<void> {
	await visibleSchedule(access, id);
	await deleteSchedule(access.userId, id, { token });
}

export async function runFor(access: SchedulesAccess, id: string): Promise<ScheduleRun> {
	await visibleSchedule(access, id);
	return runNow(access.userId, id);
}

/** The next three run times of a recurrence in a zone, or why it is refused. Stores nothing. */
export function previewRuns(recurrence: unknown, timezone: string) {
	if (!isValidTimezone(timezone)) {
		return { ok: false as const, error: "That is not a known timezone." };
	}
	const now = new Date();
	const checked = validateRecurrence(recurrence, timezone, now);
	if (!checked.ok) return { ok: false as const, error: checked.error };
	return {
		ok: true as const,
		description: describeRecurrence(checked.recurrence),
		next: nextOccurrences(checked.recurrence, timezone, now, now, 3),
	};
}

/** Whether the user has given scheduled chats background access, and what depends on it. */
export async function backgroundAccess(userId: ObjectId) {
	return {
		// Off a gateway there is nothing to grant: schedules need no per-person token.
		required: isGatewayPreset(),
		// The sign-in left a grant (turning a chat schedule on can use it again) ...
		granted: await hasGrant(userId),
		// ... and whether scheduled chats are using it now.
		active: await scheduleGrantUsable(userId),
		chatSchedules: await collections.schedules.countDocuments({
			userId: await ownerFilterValue(userId),
			kind: "chat",
		}),
	};
}

const REVOKED_REASON =
	"Background access was stopped. Turn the schedule back on to let it run while you are away again.";

/**
 * Stop background access for schedules: the user's chat schedules switch off and stop using the
 * grant. The grant itself stays (it is what keeps their sessions signed in); turning a chat
 * schedule on, or signing in again, gives it back. Answers how many schedules were switched off.
 */
export async function stopBackgroundAccess(userId: ObjectId): Promise<number> {
	await stopScheduleUse(userId);
	// Connected apps were given this access too: they ask for it again.
	await newGrantGeneration(userId);
	return disableChatSchedules(userId, REVOKED_REASON);
}
