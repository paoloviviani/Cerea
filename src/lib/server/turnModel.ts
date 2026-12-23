import type { ProcessedModel } from "#lib/server/models.ts";
import {
	findCustomModel,
	resolveConversationModel,
	type Filter,
} from "#lib/server/customModels.ts";
import { askedModelsFor } from "#lib/server/visibleModels.ts";
import { customModelObjectId } from "#lib/utils/customModelId.ts";

/** The gateway could not say whether the user's own model is still theirs. */
export const UNREACHABLE = "unreachable";

/**
 * The model a conversation's turn runs on for this caller. A user's own (`my/`) model is found
 * only in their own list, whether the chat is on it or on a custom model based on it. When that
 * list cannot be read the answer is `UNREACHABLE`: no other model ever stands in for it.
 */
export async function turnModelFor(
	locals: App.Locals,
	modelId: string,
	owner: Filter | undefined
): Promise<ProcessedModel | typeof UNREACHABLE | undefined> {
	const custom =
		owner && customModelObjectId(modelId) ? await findCustomModel(owner, modelId) : null;
	const listed = await askedModelsFor(locals, custom?.baseModelId ?? modelId);
	if (!listed) return UNREACHABLE;
	return (await resolveConversationModel(modelId, owner, listed))?.model;
}
