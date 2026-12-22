/**
 * How the browser extension signs in to this Cerea (ADR 0149): the identity provider, the
 * client and the flow galopin uses. The issuer and client are the ones the machine link
 * validates tokens against (`machineAuth.ts`). Public (no session; exempted by route id in
 * `hooks/handle.ts`), and nothing in it is secret.
 */
import type { RequestHandler } from "@sveltejs/kit";
import { browserEnabled } from "#lib/server/browser/settings.ts";
import { machineClientId, machineFlow, machineIssuer } from "#lib/server/code/machineAuth.ts";
import { localConnectorsEnabled } from "#lib/server/codeEnabled.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/** The issuer a browser's token is checked against, or "" when none is configured. */
function issuerOrNone(): string {
	try {
		return machineIssuer();
	} catch {
		return "";
	}
}

export const GET: RequestHandler = async () => {
	const issuer = issuerOrNone();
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
