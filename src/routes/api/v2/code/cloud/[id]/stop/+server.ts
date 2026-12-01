/** Stop one of the signed-in user's cloud environments (ADR 0130). Allowed even when the administrator has turned the feature off: stopping is always safe. */
import { json, type RequestHandler } from "@sveltejs/kit";
import { cloudErrorResponse, cloudUser } from "$lib/server/code/cloud/http";
import { stopFor } from "$lib/server/code/cloud/environments";

export const POST: RequestHandler = async ({ locals, params }) => {
	try {
		const userId = await cloudUser(locals);
		return json({ environment: await stopFor(userId, params.id ?? "") });
	} catch (err) {
		return cloudErrorResponse(err);
	}
};
