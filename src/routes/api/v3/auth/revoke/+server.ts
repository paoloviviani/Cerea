/** RFC 7009: either token ends the app's sign-in; an unknown one answers the same 200. */
import type { RequestHandler } from "@sveltejs/kit";
import { ownerOfToken, revokeByToken } from "#lib/server/appSignIn/store.ts";
import { addressAllowed, clientAddress, userAllowed } from "#lib/server/appSignIn/limits.ts";
import {
	oauthError,
	oauthJson,
	oauthRoute,
	rateLimited,
	readForm,
} from "#lib/server/appSignIn/oauthHttp.ts";

export const POST: RequestHandler = oauthRoute(async (event) => {
	if (!addressAllowed("revoke", clientAddress(event))) return rateLimited();
	const form = await readForm(event.request);
	const token = form?.get("token");
	if (!token) return oauthError("invalid_request", "Send the token as a form value.");
	const owner = await ownerOfToken(token);
	if (owner && !userAllowed("revoke", owner)) return rateLimited();
	await revokeByToken(token);
	return oauthJson({});
});
