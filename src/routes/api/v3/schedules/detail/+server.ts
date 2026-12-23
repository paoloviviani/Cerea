import { getScheduleEndpoint } from "#lib/api/v3/schedules.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireScheduling, scheduled, toSchedule } from "#lib/server/api/v3/schedules.ts";
import { requireSchedulesAccess } from "#lib/server/schedules/api.ts";
import { visibleSchedule } from "#lib/server/schedules/manage.ts";

export const GET = apiRoute(
	getScheduleEndpoint,
	async ({ locals, query: { scheduleId } }) => {
		const access = await requireSchedulesAccess(locals);
		return toSchedule(await scheduled(() => visibleSchedule(access, scheduleId)));
	},
	{ before: requireScheduling }
);

export const fallback = apiMethodNotAllowed;
