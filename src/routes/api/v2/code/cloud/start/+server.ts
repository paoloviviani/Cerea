/** Start the signed-in user's cloud environment (ADR 0130). */
import { json, type RequestHandler } from "@sveltejs/kit";
import { cloudErrorResponse, cloudUserEnabled } from "$lib/server/code/cloud/http";
import { startFor } from "$lib/server/code/cloud/environments";

export const POST: RequestHandler = async ({ locals }) => {
	try {
		const userId = await cloudUserEnabled(locals);
		return json({ environment: await startFor(userId) });
	} catch (err) {
		return cloudErrorResponse(err);
	}
};
