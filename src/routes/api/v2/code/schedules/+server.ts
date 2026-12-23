/**
 * Scheduled actions: the caller's own list, and creation. Owner-only, and
 * under `/api/v2/code/`, so a sign-in older than 7 days is refused by the
 * hook before this runs. See `server/schedules/` for what a schedule is.
 *
 * Chat schedules are for every signed-in user; agent schedules are only seen
 * and made by a person the /code panel is on for (`requireSchedulesAccess`).
 * Creating or switching on a chat schedule makes its gateway key with the
 * caller's own session token, so it travels from here to the store.
 */

import type { RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { answering, requireJsonBody, requireSchedulesAccess } from "#lib/server/schedules/api.ts";
import { createFor, visibleSchedules } from "#lib/server/schedules/manage.ts";
import { scheduleView } from "#lib/server/schedules/store.ts";
import { maxSchedulesPerUser } from "#lib/server/schedules/limits.ts";

export const GET: RequestHandler = async ({ locals }) => {
	const rows = await visibleSchedules(await requireSchedulesAccess(locals));
	return superjsonResponse({
		schedules: await Promise.all(rows.map((row) => scheduleView(row))),
		limit: maxSchedulesPerUser(),
	});
};

export const POST: RequestHandler = async ({ locals, request }) => {
	const access = await requireSchedulesAccess(locals);
	requireJsonBody(request);
	const body = await request.json().catch(() => null);
	const schedule = await answering(() => createFor(access, body, locals.token));
	return superjsonResponse({ schedule: await scheduleView(schedule) }, { status: 201 });
};
