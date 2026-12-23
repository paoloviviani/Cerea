import { previewScheduleEndpoint } from "#lib/api/v3/schedules.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireScheduling, storedRecurrence } from "#lib/server/api/v3/schedules.ts";
import { previewRuns } from "#lib/server/schedules/manage.ts";

export const POST = apiRoute(
	previewScheduleEndpoint,
	({ body: { recurrence, timezone } }) => {
		const preview = previewRuns(storedRecurrence(recurrence), timezone);
		if (!preview.ok) throw new ApiProblem("invalid_request", preview.error);
		return { description: preview.description, next: preview.next };
	},
	{ before: requireScheduling }
);

export const fallback = apiMethodNotAllowed;
