/**
 * Where MCP Apps may be shown: off, only the deployment's connectors, or all (see
 * `appsMode.ts`). Site-wide, administrator only. Stored like the dictation mode: the
 * environment's `MCP_APPS` is the default and a saved value overrides it.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { config } from "#lib/server/config.ts";
import { logger } from "#lib/server/logger.ts";
import { requireAdmin } from "#lib/server/admin.ts";
import { appsMode } from "#lib/server/mcp/appsMode.ts";
import { APPS_MODES } from "#lib/server/mcp/appsMode.parse.ts";
import { appConfig } from "#lib/server/appConfig.ts";

const body = z.object({ mode: z.enum(APPS_MODES) });

export const GET: RequestHandler = async ({ locals }) => {
	await requireAdmin(locals);
	return json({
		mode: appsMode(),
		available: APPS_MODES,
		configurable: appConfig.ENABLE_CONFIG_MANAGER,
	});
};

export const PATCH: RequestHandler = async ({ locals, request }) => {
	const admin = await requireAdmin(locals);
	if (!appConfig.ENABLE_CONFIG_MANAGER) {
		error(
			409,
			"This deployment stores configuration in the environment only " +
				"(ENABLE_CONFIG_MANAGER is not true): set MCP_APPS there instead."
		);
	}
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, `Pick one of: ${APPS_MODES.join(", ")}.`);
	const before = appsMode();
	await config.set("MCP_APPS", parsed.data.mode);
	logger.info({ from: before, to: parsed.data.mode, admin: admin.email }, "mcp_apps_mode_changed");
	return json({ mode: appsMode() });
};
