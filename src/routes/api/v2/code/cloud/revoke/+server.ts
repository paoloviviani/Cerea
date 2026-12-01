/** RFC 7009: a cloud environment's galopin revokes its own credential (ADR 0130). Answers 200 whatever it was given. */
import { json, type RequestHandler } from "@sveltejs/kit";
import { revokeCredential } from "$lib/server/code/cloud/environments";

export const POST: RequestHandler = async ({ request }) => {
	const params = new URLSearchParams(await request.text().catch(() => ""));
	await revokeCredential(params.get("token") ?? "").catch(() => undefined);
	return json({}, { headers: { "Cache-Control": "no-store" } });
};
