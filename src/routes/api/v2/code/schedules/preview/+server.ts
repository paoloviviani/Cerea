import type { RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { error } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireJsonBody, requireSchedules } from "#lib/server/schedules/api.ts";
import { previewRuns } from "#lib/server/schedules/manage.ts";

const bodySchema = z.object({ recurrence: z.unknown(), timezone: z.string().max(64) });

/**
 * The editor's preview: the next three run times of a recurrence in a zone, or
 * the reason it is refused (the 15-minute floor included). Nothing is stored.
 */
export const POST: RequestHandler = async ({ locals, request }) => {
	await requireSchedules(locals);
	requireJsonBody(request);
	const parsed = bodySchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Expected { recurrence, timezone }.");
	return superjsonResponse(previewRuns(parsed.data.recurrence, parsed.data.timezone));
};
