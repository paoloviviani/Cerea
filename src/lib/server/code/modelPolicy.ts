import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { isCustomModelId } from "#lib/utils/customModelId.ts";

/**
 * Which models the panel may offer and drive on a machine.
 *
 * Gateway models (`pystino/*`) bill through Pystino's ledger and policy; anything else
 * (opencode's free catalog, a provider key on the machine) bypasses both. A machine
 * therefore offers non-gateway models only while the administrator allows them
 * (`ownModels.ts`, ADR 0180) and it keeps the engine's own providers
 * (`--allow-opencode-provider`) or was paired when free models could still be allowed;
 * its hello's policy says either as `allowFreeModels`. The agent enforces this
 * too; Cerea enforces it again here, whatever the hello says, so that an older or
 * modified agent still cannot be driven onto one from Cerea.
 */
export const GATEWAY_PROVIDER = "pystino";

/** The fields of a machine's model the policy reads: its id and, when the machine
 * says, the provider it bills through. Pystino models carry `pystino`; galopin stamps
 * that on every model that goes through its own gateway proxy (Mistral Vibe, goose),
 * whose ids are bare aliases. */
export interface ModelRef {
	id: string;
	providerId?: string | null;
}

export function isGatewayModel(model: ModelRef): boolean {
	return model.providerId === GATEWAY_PROVIDER || model.id.startsWith(`${GATEWAY_PROVIDER}/`);
}

export function allowsModel(
	device: Pick<CodeDevice, "policy">,
	model: ModelRef,
	/** The administrator's switch, from `ownModelsAllowed()`. */
	ownModels: boolean
): boolean {
	// Custom models are chat-only: a person's own prompt-plus-base variant has no
	// meaning on a machine, and "free models allowed" must not read as "any id".
	if (isCustomModelId(model.id)) return false;
	return (ownModels && device.policy?.allowFreeModels === true) || isGatewayModel(model);
}

/** Splits a machine's model list into what the panel may show and how many it hid. */
export function filterModels<T extends ModelRef>(
	device: Pick<CodeDevice, "policy">,
	models: T[],
	ownModels: boolean
): { models: T[]; hidden: number } {
	const shown = models.filter((model) => allowsModel(device, model, ownModels));
	return { models: shown, hidden: models.length - shown.length };
}
