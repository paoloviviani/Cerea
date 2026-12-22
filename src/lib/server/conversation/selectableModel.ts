/** Whether the caller may put a conversation on this model: a catalogue id or their own custom one. */
import { isSelectableModel, type conversationOwnerFilter } from "#lib/server/customModels.ts";
import { validModelIdSchema } from "#lib/server/models.ts";
import { isSelectableCatalogueId } from "#lib/server/visibleModels.ts";

export function maySelectModel(
	locals: App.Locals,
	model: string,
	owner: Awaited<ReturnType<typeof conversationOwnerFilter>>
): Promise<boolean> {
	return isSelectableModel(model, owner, (id) =>
		isSelectableCatalogueId(locals, id, (i) => validModelIdSchema.safeParse(i).success)
	);
}
