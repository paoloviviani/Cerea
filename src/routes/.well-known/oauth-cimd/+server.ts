import { base } from "#lib/utils/base.ts";
import { OIDConfig } from "#lib/server/auth.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/**
 * See https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/
 */
export const GET = ({ url }) => {
	if (!OIDConfig.CLIENT_ID) {
		return new Response("Client ID not found", { status: 404 });
	}
	if (OIDConfig.CLIENT_ID !== "__CIMD__") {
		return new Response(
			`Client ID is manually set to something other than '__CIMD__': ${OIDConfig.CLIENT_ID}`,
			{
				status: 404,
			}
		);
	}
	return new Response(
		JSON.stringify({
			client_id: new URL(url, appConfig.PUBLIC_ORIGIN || url.origin).toString(),
			client_name: appConfig.PUBLIC_APP_NAME || "Cerea",
			client_uri: `${appConfig.PUBLIC_ORIGIN || url.origin}${base}`,
			redirect_uris: [
				new URL(`${base}/login/callback`, appConfig.PUBLIC_ORIGIN || url.origin).toString(),
			],
			token_endpoint_auth_method: "none",
			scopes: OIDConfig.SCOPES,
		}),
		{
			headers: {
				"Content-Type": "application/json",
			},
		}
	);
};
