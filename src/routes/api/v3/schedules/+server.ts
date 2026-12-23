import {
	createScheduleEndpoint,
	deleteScheduleEndpoint,
	listSchedulesEndpoint,
	updateScheduleEndpoint,
} from "#lib/api/v3/schedules.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import {
	requireScheduling,
	scheduled,
	storedBody,
	toSchedule,
} from "#lib/server/api/v3/schedules.ts";
import { requireSchedulesAccess } from "#lib/server/schedules/api.ts";
import { maxSchedulesPerUser } from "#lib/server/schedules/limits.ts";
import {
	createFor,
	deleteFor,
	updateFor,
	visibleSchedule,
	visibleSchedules,
} from "#lib/server/schedules/manage.ts";

export const GET = apiRoute(
	listSchedulesEndpoint,
	async ({ locals }) => {
		const rows = await visibleSchedules(await requireSchedulesAccess(locals));
		return {
			items: await Promise.all(rows.map((row) => toSchedule(row))),
			maxSchedules: maxSchedulesPerUser(),
		};
	},
	{ before: requireScheduling }
);

export const POST = apiRoute(
	createScheduleEndpoint,
	async ({ locals, body }) => {
		const access = await requireSchedulesAccess(locals);
		return toSchedule(await scheduled(() => createFor(access, storedBody(body), locals.token)));
	},
	{ before: requireScheduling }
);

export const PATCH = apiRoute(
	updateScheduleEndpoint,
	async ({ locals, body: { scheduleId, ...change } }) => {
		const access = await requireSchedulesAccess(locals);
		const existing = await scheduled(() => visibleSchedule(access, scheduleId));
		if (change.target && change.target.kind !== existing.kind) {
			throw new ApiProblem("invalid_request", "A schedule cannot change what it runs.", {
				fields: ["body.target.kind"],
			});
		}
		const patch = storedBody(change);
		return toSchedule(await scheduled(() => updateFor(access, scheduleId, patch, locals.token)));
	},
	{ before: requireScheduling }
);

export const DELETE = apiRoute(
	deleteScheduleEndpoint,
	async ({ locals, query: { scheduleId } }) => {
		const access = await requireSchedulesAccess(locals);
		await scheduled(() => deleteFor(access, scheduleId, locals.token));
		return undefined;
	},
	{ before: requireScheduling }
);

export const fallback = apiMethodNotAllowed;
