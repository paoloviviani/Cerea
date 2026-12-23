import type { ProcessedModel } from "#lib/server/models.ts";
import {
	findCustomModel,
	resolveConversationModel,
	type Filter,
} from "#lib/server/customModels.ts";
import { modelsFor } from "#lib/server/visibleModels.ts";
import { customModelObjectId } from "#lib/utils/customModelId.ts";

/**
 * The model a conversation's turn runs on for this caller. A user's own (`my/`) model is found
 * only in their own list, whether the chat is on it or on a custom model based on it.
 */
export async function turnModelFor(
	locals: App.Locals,
	modelId: string,
	owner: Filter | undefined
): Promise<ProcessedModel | undefined> {
	const custom =
		owner && customModelObjectId(modelId) ? await findCustomModel(owner, modelId) : null;
	const listed = await modelsFor(locals, custom?.baseModelId ?? modelId);
	return (await resolveConversationModel(modelId, owner, listed))?.model;
}
