/**
 * How the browser extension signs in to this Cerea (ADR 0149): the identity provider, the
 * client and the flow galopin uses. The issuer and client are the ones the machine link
 * validates tokens against (`machineAuth.ts`). Public (no session; exempted by route id in
 * `hooks/handle.ts`), and nothing in it is secret.
 */
import type { RequestHandler } from "@sveltejs/kit";
import { extensionAvailable, extensionIssuer } from "#lib/server/browser/extensionAvailable.ts";
import { machineClientId, machineFlow } from "#lib/server/code/machineAuth.ts";
import { appConfig } from "#lib/server/appConfig.ts";

export const GET: RequestHandler = async () => {
	return Response.json(
		{
			available: extensionAvailable(),
			issuer: extensionIssuer(),
			clientId: machineClientId(),
			flow: machineFlow(),
			name: appConfig.PUBLIC_APP_NAME?.trim() || "Cerea",
		},
		{ headers: { "cache-control": "no-store" } }
	);
};
