/**
 * The share of a model's context window at which a long chat is summarised for the model
 * (compaction, ADR 0171). Site-wide, administrator only; stored in the chat's own `config`
 * collection like the code mode switch.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { config } from "#lib/server/config.ts";
import { logger } from "#lib/server/logger.ts";
import { requireAdmin } from "#lib/server/admin.ts";
import {
	COMPACTION_PERCENT_MAX as MAX,
	COMPACTION_PERCENT_MIN as MIN,
	compactionPercent,
} from "#lib/server/compactionPercent.ts";
import { appConfig } from "#lib/server/appConfig.ts";

const body = z.object({ percent: z.number().int().min(MIN).max(MAX) });

export const GET: RequestHandler = async ({ locals }) => {
	await requireAdmin(locals);
	return json({
		percent: compactionPercent(),
		min: MIN,
		max: MAX,
		configurable: appConfig.ENABLE_CONFIG_MANAGER,
	});
};

export const PATCH: RequestHandler = async ({ locals, request }) => {
	const admin = await requireAdmin(locals);
	if (!appConfig.ENABLE_CONFIG_MANAGER) {
		error(
			409,
			"This deployment stores configuration in the environment only " +
				"(ENABLE_CONFIG_MANAGER is not true): set CHAT_COMPACTION_PERCENT there instead."
		);
	}
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) {
		error(400, `Send { percent } as a whole number from ${MIN} to ${MAX}.`);
	}
	const before = compactionPercent();
	await config.set("CHAT_COMPACTION_PERCENT", String(parsed.data.percent));
	logger.info(
		{ from: before, to: parsed.data.percent, admin: admin.email },
		"compaction_percent_changed"
	);
	return json({ percent: compactionPercent() });
};
