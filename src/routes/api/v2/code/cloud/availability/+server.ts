/** Whether cloud environments are on for this user, and whether the manager and runsc are healthy (ADR 0130). */
import { json, type RequestHandler } from "@sveltejs/kit";
import { cloudErrorResponse, cloudUser } from "$lib/server/code/cloud/http";
import { availabilityFor } from "$lib/server/code/cloud/environments";

export const GET: RequestHandler = async ({ locals }) => {
	try {
		const userId = await cloudUser(locals);
		return json(await availabilityFor(userId), { headers: { "Cache-Control": "no-store" } });
	} catch (err) {
		return cloudErrorResponse(err);
	}
};
