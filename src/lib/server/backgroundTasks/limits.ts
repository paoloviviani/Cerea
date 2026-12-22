/**
 * The deployment's levers on background tasks (ADR 0143), read at call time.
 *
 * `BACKGROUND_TASKS_MAX_PER_USER`: tasks one user may have running at once (default 3). The only
 * knob: a user cannot change it. A further start is refused with a message the model reads.
 * `CHAT_SCHEDULES_ENABLED=false` (the background-work kill switch) also stops tasks being offered.
 */

import { schedulesEnabled } from "#lib/server/schedules/limits.ts";
import { appConfig } from "#lib/server/appConfig.ts";

export const DEFAULT_MAX_RUNNING_TASKS_PER_USER = 3;

export function maxRunningTasksPerUser(): number {
	const raw = (appConfig.BACKGROUND_TASKS_MAX_PER_USER ?? "").trim();
	const parsed = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : 0;
	return parsed > 0 ? parsed : DEFAULT_MAX_RUNNING_TASKS_PER_USER;
}

/** Whether tasks are offered at all: the same switch as the other work that runs without the user. */
export function backgroundTasksEnabled(): boolean {
	return schedulesEnabled();
}
