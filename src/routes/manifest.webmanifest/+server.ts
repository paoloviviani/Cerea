/**
 * The web app manifest (why it is a route and not a static file:
 * `#lib/server/manifest.ts`). Served with no session, exactly as the static
 * file it replaces was: the login wall exempts this route id, because an
 * install prompt — and the analyzers that score one — resolve the manifest
 * before anyone has signed in.
 */
import { base } from "#lib/utils/base.ts";
import { codeAgentsEnabled } from "#lib/server/codeEnabled.ts";
import { buildWebAppManifest } from "#lib/server/manifest.ts";

import type { RequestHandler } from "./$types";
import { appConfig } from "#lib/server/appConfig.ts";

export const GET: RequestHandler = () => {
	const manifest = buildWebAppManifest({
		appName: appConfig.PUBLIC_APP_NAME || "Cerea",
		basePath: base,
		assetDir: appConfig.PUBLIC_APP_ASSETS || "chatui",
		agentsEnabled: codeAgentsEnabled(),
	});

	return new Response(JSON.stringify(manifest), {
		headers: {
			"Content-Type": "application/manifest+json",
			"Cache-Control": "public, max-age=3600",
		},
	});
};
