import { setDefaultBrowserEndpoint } from "#lib/api/v3/browser.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireBrowserUse } from "#lib/server/browser/gate.ts";
import { setDefaultDevice } from "#lib/server/browser/machineChoice.ts";

export const PUT = apiRoute(setDefaultBrowserEndpoint, async ({ locals, body }) => {
	const { userId } = requireBrowserUse(locals);
	// Another user's computer, a revoked one or a bad id is not found.
	if (!(await setDefaultDevice(userId, body.computerId))) {
		throw new ApiProblem("not_found", "No such computer.");
	}
	return { computerId: body.computerId };
});

export const fallback = apiMethodNotAllowed;
