/**
 * RFC 6749 sections 4.1.3 and 6 for native apps (ADR 0169): `authorization_code` with PKCE and
 * `refresh_token`. Apps are public clients, so `client_id` is the name the app signed in with.
 */
import type { RequestHandler } from "@sveltejs/kit";
import { exchangeCode, rotateRefresh, type Grant } from "#lib/server/appSignIn/store.ts";
import { addressAllowed, clientAddress, userAllowed } from "#lib/server/appSignIn/limits.ts";
import {
	oauthError,
	oauthJson,
	oauthRoute,
	rateLimited,
	readForm,
} from "#lib/server/appSignIn/oauthHttp.ts";

export const POST: RequestHandler = oauthRoute(async (event) => {
	if (!addressAllowed("token", clientAddress(event))) return rateLimited();
	const form = await readForm(event.request);
	if (!form) return oauthError("invalid_request", "Send one form-encoded value per parameter.");

	const allowUser = (key: string) => userAllowed("token", key);
	const value = (name: string) => form.get(name) ?? "";
	let grant: Grant;
	switch (form.get("grant_type")) {
		case "authorization_code": {
			const needed = ["code", "client_id", "redirect_uri", "code_verifier"];
			if (needed.some((name) => !value(name))) {
				return oauthError("invalid_request", `Required: ${needed.join(", ")}.`);
			}
			grant = await exchangeCode({
				code: value("code"),
				clientId: value("client_id"),
				redirectUri: value("redirect_uri"),
				verifier: value("code_verifier"),
				allowUser,
			});
			break;
		}
		case "refresh_token":
			if (!value("refresh_token") || !value("client_id")) {
				return oauthError("invalid_request", "Required: refresh_token, client_id.");
			}
			grant = await rotateRefresh({
				refreshToken: value("refresh_token"),
				clientId: value("client_id"),
				allowUser,
			});
			break;
		case null:
			return oauthError("invalid_request", "Required: grant_type.");
		default:
			return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
	}
	if (!grant.ok) {
		return grant.limited ? rateLimited() : oauthError("invalid_grant", "The grant is not valid.");
	}
	return oauthJson({
		access_token: grant.tokens.accessToken,
		token_type: "Bearer",
		expires_in: grant.tokens.expiresIn,
		refresh_token: grant.tokens.refreshToken,
		// For renewing this sign-in later (`/app-sign-in?sign_in_id=`).
		sign_in_id: grant.tokens.signInId,
	});
});
