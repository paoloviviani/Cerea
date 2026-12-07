import type { RequestHandler } from "./$types";
import { json } from "@sveltejs/kit";
import { handleDocumentServerCallback } from "$lib/server/euroOffice/callback";

/**
 * Where the Office editor server reports what happens to an open document: it has no session, so
 * the route is on the login wall's list and the checks are `handleDocumentServerCallback`'s (a
 * signed link for one file version, the server's JWT, an allow-listed result URL).
 */
export const POST: RequestHandler = async ({ params, request, getClientAddress }) => {
	let address: string | undefined;
	try {
		address = getClientAddress();
	} catch {
		address = undefined;
	}
	const answer = await handleDocumentServerCallback({
		token: params.token,
		body: await request.text(),
		authorization: request.headers.get("authorization"),
		address,
	});
	return json(answer.body, { status: answer.status, headers: { "Cache-Control": "no-store" } });
};
