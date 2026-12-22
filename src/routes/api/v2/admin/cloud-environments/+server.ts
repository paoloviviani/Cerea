/**
 * Cloud environments (ADR 0130): the administrator's switch. It can turn hosted environments off
 * for the whole deployment, never on beyond the operator's own CLOUD_ENVIRONMENTS. Turning it
 * off stops new environments and refuses starts; an environment already running keeps running until
 * it is stopped or idles out, and its owner can still delete it. Who may change it is the gateway's
 * answer (`requireAdmin`). Per group, the gateway's `code_agents` capability already decides who may
 * use coding agents at all, cloud environments included.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { config } from "#lib/server/config.ts";
import { logger } from "#lib/server/logger.ts";
import { requireAdmin } from "#lib/server/admin.ts";
import {
	adminAllowsCloudEnvironments,
	cloudEnvironmentsOffReason,
	machinesDeployed,
} from "#lib/server/code/cloud/settings.ts";
import { appConfig } from "#lib/server/appConfig.ts";

function status() {
	return {
		deployed: machinesDeployed(),
		enabled: adminAllowsCloudEnvironments(),
		reason: cloudEnvironmentsOffReason(),
		configurable: appConfig.ENABLE_CONFIG_MANAGER,
	};
}

export const GET: RequestHandler = async ({ locals }) => {
	await requireAdmin(locals);
	return json(status());
};

export const PUT: RequestHandler = async ({ locals, request }) => {
	const admin = await requireAdmin(locals);
	if (!appConfig.ENABLE_CONFIG_MANAGER) {
		error(
			409,
			"This deployment stores configuration in the environment only (ENABLE_CONFIG_MANAGER is not true)."
		);
	}
	const parsed = z
		.object({ enabled: z.boolean() })
		.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Expected { enabled: boolean }.");
	const before = adminAllowsCloudEnvironments();
	await config.set("CLOUD_ENVIRONMENTS_ENABLED", parsed.data.enabled ? "true" : "false");
	logger.info(
		{ admin: admin.email, from: before, to: parsed.data.enabled },
		"cloud_environments_switch_changed"
	);
	return json(status());
};
