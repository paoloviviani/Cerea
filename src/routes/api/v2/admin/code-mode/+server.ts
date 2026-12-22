/**
 * Whether code the model runs in the server sandbox may call the conversation's tools (code mode,
 * ADR 0141). Site-wide, administrator only. Stored in the chat's own `config` collection like the
 * sub-agent switch; who may change it is the gateway's answer (`requireAdmin`).
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { config } from "#lib/server/config.ts";
import { logger } from "#lib/server/logger.ts";
import { requireAdmin } from "#lib/server/admin.ts";
import { codeModeSwitchOn } from "#lib/server/codeMode.ts";
import { appConfig } from "#lib/server/appConfig.ts";

const body = z.object({ enabled: z.boolean() });

export const GET: RequestHandler = async ({ locals }) => {
	await requireAdmin(locals);
	return json({
		enabled: codeModeSwitchOn(),
		configurable: appConfig.ENABLE_CONFIG_MANAGER,
	});
};

export const PATCH: RequestHandler = async ({ locals, request }) => {
	const admin = await requireAdmin(locals);
	if (!appConfig.ENABLE_CONFIG_MANAGER) {
		error(
			409,
			"This deployment stores configuration in the environment only " +
				"(ENABLE_CONFIG_MANAGER is not true): set CHAT_CODE_MODE there instead."
		);
	}
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) {
		error(400, "Send { enabled: true } or { enabled: false }.");
	}
	const before = codeModeSwitchOn();
	await config.set("CHAT_CODE_MODE", parsed.data.enabled ? "true" : "false");
	// Logged with who and from what: code mode changes how a turn calls tools, which somebody will
	// want to date when comparing a deployment with and without it.
	logger.info({ from: before, to: parsed.data.enabled, admin: admin.email }, "code_mode_changed");
	return json({ enabled: codeModeSwitchOn() });
};
