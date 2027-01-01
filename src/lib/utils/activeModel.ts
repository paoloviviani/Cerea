/**
 * Which model in a provider's list is "active" for a session: the session's
 * explicit model when the list still carries it, else the list's own
 * default — never a stale fallback across the two, so a removed explicit
 * choice reads as "not in the list" (nothing matches) rather than silently
 * landing on the default. Ids are matched exactly as given: a
 * provider-prefixed id (`pystino/glm-5.3-flash`) and a bare one
 * (`glm-5.3-flash`) are different ids, and the caller is responsible for
 * passing the same form the list uses.
 */
export interface ActiveModelCandidate {
	id: string;
	isDefault?: boolean;
}

export function resolveActiveModel<T extends ActiveModelCandidate>(
	modelId: string | null | undefined,
	models: T[] | null | undefined
): T | undefined {
	if (modelId) return models?.find((model) => model.id === modelId);
	return models?.find((model) => model.isDefault);
}

/**
 * The model a computer offers for the user's saved default for new sessions. The default is saved
 * as the gateway's bare id, while opencode lists the same model as `pystino/<id>` (Vibe and goose
 * list it bare): the exact id first, else that one. Never another prefix: `opencode/<id>` is a
 * different, unmetered model, and so is one another provider lists under the same id.
 */
export function findOfferedModel<T extends { id: string; providerId?: string | null }>(
	models: T[],
	saved: string
): T | undefined {
	const own = (model: T) =>
		!model.providerId || model.providerId === "pystino" || model.id.startsWith("pystino/");
	return (
		models.find((model) => model.id === saved && own(model)) ??
		models.find((model) => model.id === `pystino/${saved}`)
	);
}

/**
 * A delegate profile's model in an agent's list. A profile holds the computer's own id for any
 * model, the user's providers included; agents spell a gateway model `m` or `pystino/m`.
 */
export function findProfileModel<T extends { id: string; providerId?: string | null }>(
	models: T[],
	saved: string
): T | undefined {
	return (
		models.find((model) => model.id === saved) ??
		findOfferedModel(models, saved) ??
		findOfferedModel(models, saved.replace(/^pystino\//, ""))
	);
}
