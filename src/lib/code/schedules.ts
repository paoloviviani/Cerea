/** Scheduled actions, from a page. */

import type { Recurrence, ScheduleRunView, ScheduleView } from "#lib/types/Schedule.ts";
import { root, unwrap } from "#lib/code/client.ts";

export type { Recurrence, ScheduleRunView, ScheduleView };

// ── Scheduled actions ─────────────────────────────────────────────────────
// `/api/v2/code/schedules`: the caller's own timetable. Under the /code prefix,
// so a stale sign-in answers `reauth_required` here like everywhere else.

/** What the editor sends; the server validates all of it again. */
export interface ScheduleInput {
	/** What runs it; absent means a coding agent (every body before chat had none). */
	kind?: "agent" | "chat";
	name: string;
	prompt: string;
	recurrence: Recurrence;
	timezone: string;
	enabled?: boolean;
	/** Stop after this many runs; `null` clears the cap (absent leaves it as it is). */
	maxOccurrences?: number | null;
	target: Record<string, unknown>;
}

const jsonInit = (method: string, body?: unknown): RequestInit => ({
	method,
	headers: { "content-type": "application/json" },
	...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export async function listSchedules(): Promise<{ schedules: ScheduleView[]; limit: number }> {
	return unwrap(await fetch(`${root()}/schedules`));
}

export async function createSchedule(input: ScheduleInput): Promise<{ schedule: ScheduleView }> {
	return unwrap(await fetch(`${root()}/schedules`, jsonInit("POST", input)));
}

export async function updateSchedule(
	id: string,
	patch: Partial<ScheduleInput>
): Promise<{ schedule: ScheduleView }> {
	return unwrap(
		await fetch(`${root()}/schedules/${encodeURIComponent(id)}`, jsonInit("PATCH", patch))
	);
}

export async function deleteSchedule(id: string): Promise<{ deleted: boolean }> {
	return unwrap(await fetch(`${root()}/schedules/${encodeURIComponent(id)}`, jsonInit("DELETE")));
}

/** One immediate run; the executor's overlap rule applies, so the answer may be a skip. */
export async function runScheduleNow(id: string): Promise<{ run: ScheduleRunView }> {
	return unwrap(
		await fetch(`${root()}/schedules/${encodeURIComponent(id)}/run`, jsonInit("POST", {}))
	);
}

export async function listScheduleRuns(
	id: string
): Promise<{ schedule: ScheduleView; runs: ScheduleRunView[] }> {
	return unwrap(await fetch(`${root()}/schedules/${encodeURIComponent(id)}/runs`));
}

/** The editor's preview: the next three run times, or why the recurrence is refused. */
export async function previewRecurrence(
	recurrence: Recurrence,
	timezone: string
): Promise<{ ok: true; description: string; next: Date[] } | { ok: false; error: string }> {
	return unwrap(
		await fetch(`${root()}/schedules/preview`, jsonInit("POST", { recurrence, timezone }))
	);
}
