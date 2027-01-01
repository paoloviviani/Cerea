/**
 * Administration -> Agents (ADR 0180): "Allow models outside Pystino". Administrator only.
 * `applies` is false without a gateway, where there is nothing to decide.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { requireAdmin } from "#lib/server/admin.ts";
import { logger } from "#lib/server/logger.ts";
import { getDeploymentOwnModels, setDeploymentOwnModels } from "#lib/server/code/ownModels.ts";
import { isGatewayPreset } from "#lib/server/identity/gatewayLogin.ts";

const body = z.object({ enabled: z.boolean() });

async function view() {
	return { enabled: await getDeploymentOwnModels(), applies: isGatewayPreset() };
}

export const GET: RequestHandler = async ({ locals }) => {
	await requireAdmin(locals);
	return json(await view());
};

export const PUT: RequestHandler = async ({ locals, request }) => {
	const admin = await requireAdmin(locals);
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Send { enabled: true | false }.");
	await setDeploymentOwnModels(parsed.data.enabled);
	logger.info({ admin: admin.email, enabled: parsed.data.enabled }, "own_models_switch_changed");
	return json(await view());
};
