import { listScheduleRunsEndpoint } from "#lib/api/v3/schedules.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireScheduling, runsPage, scheduled } from "#lib/server/api/v3/schedules.ts";
import { requireSchedulesAccess } from "#lib/server/schedules/api.ts";
import { visibleSchedule } from "#lib/server/schedules/manage.ts";

export const GET = apiRoute(
	listScheduleRunsEndpoint,
	async ({ locals, query: { scheduleId, ...page } }) => {
		const access = await requireSchedulesAccess(locals);
		await scheduled(() => visibleSchedule(access, scheduleId));
		return runsPage(access.userId, scheduleId, page);
	},
	{ before: requireScheduling }
);

export const fallback = apiMethodNotAllowed;
