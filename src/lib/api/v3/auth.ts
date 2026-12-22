/**
 * The OAuth endpoints (ADR 0169, section 5), described here and served by handlers of their own:
 * form-encoded in, RFC 6749 JSON out. No server imports.
 */
import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { openEnum } from "./schema.ts";

const required = (description?: string) =>
	description ? z.string().min(1).describe(description) : z.string().min(1);

const clientId = () =>
	required("The name the app signed in with. A refresh or a renewal must send the same one.");

const authorizationCodeGrant = z
	.object({
		grant_type: z.literal("authorization_code"),
		code: required("The `code` sent to the return address. Good once, for 60 seconds."),
		client_id: clientId(),
		redirect_uri: required("The same return address as the sign-in's."),
		code_verifier: required("PKCE (RFC 7636)."),
	})
	.meta({ id: "AuthorizationCodeGrant" });

const refreshTokenGrant = z
	.object({
		grant_type: z.literal("refresh_token"),
		refresh_token: required("Replaced by every refresh: send one refresh at a time."),
		client_id: clientId(),
	})
	.meta({ id: "RefreshTokenGrant" });

const tokenRequest = z
	.discriminatedUnion("grant_type", [authorizationCodeGrant, refreshTokenGrant])
	.meta({ id: "TokenRequest" });

const tokenResponse = z
	.object({
		access_token: z.string(),
		token_type: z.literal("Bearer"),
		expires_in: z.number().int().describe("Seconds the access token is good for."),
		refresh_token: z.string(),
		sign_in_id: z
			.string()
			.describe("Sent as `sign_in_id` to the sign-in page to renew this sign-in."),
	})
	.meta({ id: "TokenResponse" });

/** RFC 6749 section 5.2. Not a problem document. */
export const oauthErrorSchema = z
	.object({
		error: openEnum([
			"invalid_request",
			"invalid_grant",
			"unsupported_grant_type",
			"temporarily_unavailable",
		]),
		error_description: z.string(),
	})
	.meta({ id: "OAuthError" });

export const tokenEndpoint = defineEndpoint({
	name: "createToken",
	method: "POST",
	path: "/api/v3/auth/token",
	area: "account",
	access: "public",
	recentSignIn: false,
	summary:
		"Exchanges an authorization code for tokens, or a refresh token for new ones. Send each parameter once.",
	errors: [],
	oauth: true,
	body: tokenRequest,
	response: tokenResponse,
});

export const revokeEndpoint = defineEndpoint({
	name: "revokeToken",
	method: "POST",
	path: "/api/v3/auth/revoke",
	area: "account",
	access: "public",
	recentSignIn: false,
	summary: "Ends the sign-in of an access or refresh token (RFC 7009). An unknown token is a 200.",
	errors: [],
	oauth: true,
	body: z.object({ token: required() }).meta({ id: "RevokeRequest" }),
	response: z.object({}),
});
