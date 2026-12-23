import type { ObjectId } from "mongodb";
import { getScheduleAccessEndpoint, stopScheduleAccessEndpoint } from "#lib/api/v3/schedules.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { backgroundAccess, stopBackgroundAccess } from "#lib/server/schedules/manage.ts";

/** As on the web: signed in, whether or not scheduled actions are switched on. */
function userOf(locals: App.Locals): ObjectId {
	if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
	return locals.user._id;
}

export const GET = apiRoute(getScheduleAccessEndpoint, ({ locals }) =>
	backgroundAccess(userOf(locals))
);

export const DELETE = apiRoute(stopScheduleAccessEndpoint, async ({ locals }) => {
	// It signs out every connected app, and an app may remove only itself.
	if (locals.appSignIn) {
		throw new ApiProblem("forbidden", "Only the web interface can stop background access.");
	}
	return { disabled: await stopBackgroundAccess(userOf(locals)) };
});

export const fallback = apiMethodNotAllowed;
