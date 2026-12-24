/**
 * Whether this deployment offers the browser extension: browser use and local connectors are on,
 * and there is an issuer for it to sign in with. The sign-in config and the download answer alike.
 */
import { browserEnabled } from "./settings.ts";
import { machineIssuer } from "#lib/server/code/machineAuth.ts";
import { localConnectorsEnabled } from "#lib/server/codeEnabled.ts";

/** The issuer a browser's token is checked against, or "" when none is configured. */
export function extensionIssuer(): string {
	try {
		return machineIssuer();
	} catch {
		return "";
	}
}

export function extensionAvailable(): boolean {
	return localConnectorsEnabled() && browserEnabled() && !!extensionIssuer();
}
