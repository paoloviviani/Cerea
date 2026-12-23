import type { RequestHandler } from "@sveltejs/kit";
import { error } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { backgroundAccess, stopBackgroundAccess } from "#lib/server/schedules/manage.ts";

/** Whether the person has given scheduled chats background access, and what depends on it. */
export const GET: RequestHandler = async ({ locals }) => {
	requireAuth(locals);
	if (!locals.user) error(401, "Login required");
	return superjsonResponse(await backgroundAccess(locals.user._id));
};

/** Stop background access for schedules (`stopBackgroundAccess`). */
export const DELETE: RequestHandler = async ({ locals }) => {
	requireAuth(locals);
	if (!locals.user) error(401, "Login required");
	const disabled = await stopBackgroundAccess(locals.user._id);
	return superjsonResponse({ revoked: true, disabled });
};
