/** What discovery says about signing an app in (ADR 0169, sections 4 and 5). */
import { API_PATH } from "#lib/api/v3/version.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { loginEnabled } from "#lib/server/auth.ts";
import { base } from "#lib/utils/base.ts";

/** Turn on with the change that adds the consent page and the token and revoke routes. */
export const APP_SIGN_IN_BUILT: boolean = false;

export function signInInfo(available: boolean = APP_SIGN_IN_BUILT && loginEnabled) {
	if (!available) return { available };
	return {
		available,
		authorize: `${base}/app-sign-in`,
		token: `${base}${API_PATH}/auth/token`,
		revoke: `${base}${API_PATH}/auth/revoke`,
	};
}

/**
 * The issuer of app sign-ins: the public origin (`PUBLIC_ORIGIN`, else the request's) plus the
 * base path. Discovery and sign-in's `iss` must both come from here, as apps compare the two.
 */
export function issuerFor(requestOrigin: string): string {
	return new URL(appConfig.PUBLIC_ORIGIN || requestOrigin).origin + base;
}
