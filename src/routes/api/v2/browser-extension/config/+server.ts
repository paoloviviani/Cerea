/**
 * How the browser extension signs in to this Cerea (ADR 0149): the identity provider, the
 * client and the flow galopin uses, from the same sources as galopin's installer
 * (`/galopin/[file]`). Public (no session; exempted by route id in `hooks/handle.ts`), and
 * nothing in it is secret.
 */
import type { RequestHandler } from "@sveltejs/kit";
import { OIDConfig } from "#lib/server/auth.ts";
import { browserEnabled } from "#lib/server/browser/settings.ts";
import { machineClientId, machineFlow } from "#lib/server/code/machineAuth.ts";
import { localConnectorsEnabled } from "#lib/server/codeEnabled.ts";
import { appConfig } from "#lib/server/appConfig.ts";

export const GET: RequestHandler = async () => {
	const issuer = OIDConfig.PROVIDER_URL;
	return Response.json(
		{
			available: localConnectorsEnabled() && browserEnabled() && !!issuer,
			issuer,
			clientId: machineClientId(),
			flow: machineFlow(),
			name: appConfig.PUBLIC_APP_NAME?.trim() || "Cerea",
		},
		{ headers: { "cache-control": "no-store" } }
	);
};
