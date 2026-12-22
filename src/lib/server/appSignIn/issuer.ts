import { base } from "#lib/utils/base.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/** Who answers an app (RFC 8414, RFC 9207): the public origin and base path, no trailing slash. */
export function issuer(url: URL): string {
	return `${new URL(appConfig.PUBLIC_ORIGIN || url.origin).origin}${base}`.replace(/\/+$/, "");
}
