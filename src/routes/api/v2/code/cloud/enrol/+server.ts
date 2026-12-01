/**
 * A cloud environment's galopin trades its one-time enrolment code for the environment's own
 * credential (ADR 0130). No session: the code is the credential, and it works once.
 */
import { json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { CloudError, redeemEnrolment } from "$lib/server/code/cloud/environments";

const body = z.object({
	code: z.string().min(1).max(200),
	galopinVersion: z.string().max(64).optional(),
});

export const POST: RequestHandler = async ({ request }) => {
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) {
		return json(
			{ error: { code: "refused", message: "That enrolment code is not valid." } },
			{ status: 403 }
		);
	}
	try {
		const grant = await redeemEnrolment(parsed.data.code);
		return json(grant, { headers: { "Cache-Control": "no-store" } });
	} catch (err) {
		if (err instanceof CloudError) {
			return json(
				{ error: { code: err.code, message: err.message } },
				{ status: err.status, headers: { "Cache-Control": "no-store" } }
			);
		}
		throw err;
	}
};
