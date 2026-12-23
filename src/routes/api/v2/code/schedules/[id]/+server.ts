import type { RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { answering, requireJsonBody, requireSchedulesAccess } from "#lib/server/schedules/api.ts";
import { deleteFor, updateFor, visibleSchedule } from "#lib/server/schedules/manage.ts";
import { scheduleView } from "#lib/server/schedules/store.ts";

export const GET: RequestHandler = async ({ locals, params }) => {
	const access = await requireSchedulesAccess(locals);
	const schedule = await answering(() => visibleSchedule(access, params.id ?? ""));
	return superjsonResponse({ schedule: await scheduleView(schedule) });
};

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	const access = await requireSchedulesAccess(locals);
	requireJsonBody(request);
	const body = await request.json().catch(() => null);
	const schedule = await answering(() => updateFor(access, params.id ?? "", body, locals.token));
	return superjsonResponse({ schedule: await scheduleView(schedule) });
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
	const access = await requireSchedulesAccess(locals);
	await answering(() => deleteFor(access, params.id ?? "", locals.token));
	return superjsonResponse({ deleted: true });
};
