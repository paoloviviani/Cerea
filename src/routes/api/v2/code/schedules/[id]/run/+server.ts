import type { RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { answering, requireSchedulesAccess } from "#lib/server/schedules/api.ts";
import { runFor } from "#lib/server/schedules/manage.ts";
import { runView } from "#lib/server/schedules/store.ts";

/** "Run now": one immediate run of the caller's own schedule (the executor's overlap rule applies). */
export const POST: RequestHandler = async ({ locals, params }) => {
	const access = await requireSchedulesAccess(locals);
	const run = await answering(() => runFor(access, params.id ?? ""));
	return superjsonResponse({ run: runView(run) });
};
