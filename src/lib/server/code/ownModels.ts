/**
 * "Allow models outside Pystino" (ADR 0180 item 6): the administrator's one switch, off by
 * default, kept beside the other agent switch. Read from Mongo each time, so every server process
 * follows it at once.
 *
 * Without a gateway there are no Pystino models to force and nothing to administer, so the
 * computer's own policy decides, as before.
 */
import { collections } from "#lib/server/database.ts";
import { getBus } from "#lib/server/bus/index.ts";
import { isGatewayPreset } from "#lib/server/identity/gatewayLogin.ts";

/** Rung when the switch moves, so each process drops the links that were told otherwise. */
export const OWN_MODELS_CHANNEL = "own-models";

export async function ownModelsAllowed(): Promise<boolean> {
	if (!isGatewayPreset()) return true;
	return (await getDeploymentOwnModels()) === true;
}

/** The stored switch, whatever the deployment is. */
export async function getDeploymentOwnModels(): Promise<boolean> {
	return (await collections.agentReviewConfig.findOne({}))?.ownModels === true;
}

export async function setDeploymentOwnModels(enabled: boolean): Promise<void> {
	await collections.agentReviewConfig.updateOne(
		{},
		{ $set: { ownModels: enabled, updatedAt: new Date() } },
		{ upsert: true }
	);
	getBus().publish(OWN_MODELS_CHANNEL);
}
