import { error, type RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { endOwnAppSignIn } from "#lib/server/appSignIn/store.ts";

/** Ends one of the user's own app sign-ins. Someone else's id reads as not found. */
export const DELETE: RequestHandler = async ({ locals, params }) => {
	if (!locals.user || locals.appSignIn) error(401, "Login required");
	if (!(await endOwnAppSignIn(locals.user._id, params.id ?? ""))) {
		error(404, "No such app");
	}
	return superjsonResponse({ removed: true });
};
