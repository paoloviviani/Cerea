import { runScheduleEndpoint } from "#lib/api/v3/schedules.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireScheduling, scheduled, toRun } from "#lib/server/api/v3/schedules.ts";
import { requireSchedulesAccess } from "#lib/server/schedules/api.ts";
import { runFor } from "#lib/server/schedules/manage.ts";

export const POST = apiRoute(
	runScheduleEndpoint,
	async ({ locals, body: { scheduleId } }) => {
		const access = await requireSchedulesAccess(locals);
		return toRun(await scheduled(() => runFor(access, scheduleId)));
	},
	{ before: requireScheduling }
);

export const fallback = apiMethodNotAllowed;
