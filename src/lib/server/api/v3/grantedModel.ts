/** Whether a model can be a user's default, judged against the models they may see now. */
import { findCustomModel, ownerFilter } from "#lib/server/customModels.ts";
import type { ProcessedModel } from "#lib/server/models.ts";
import { isCustomModelId } from "#lib/utils/customModelId.ts";

/** A model of the list, or a custom model of the user's own whose base is in it. */
export async function isSelectable(
	locals: App.Locals,
	id: string,
	visible: readonly ProcessedModel[]
): Promise<boolean> {
	if (!isCustomModelId(id)) return visible.some((model) => model.id === id);
	const row = await findCustomModel(ownerFilter(locals), id);
	return Boolean(row) && visible.some((model) => model.id === row?.baseModelId && !model.byok);
}

/**
 * `id` as the default the user can use, or null. `id` has been through `usableDefaultModel`,
 * which already judged the user's own `my/` models and keeps one while the gateway cannot be
 * asked, when the list holds none of them.
 */
export async function grantedDefault(
	locals: App.Locals,
	id: string | undefined,
	visible: readonly ProcessedModel[]
): Promise<string | null> {
	if (!id || visible.length === 0) return null;
	if (id.startsWith("my/")) return id;
	return (await isSelectable(locals, id, visible)) ? id : null;
}
