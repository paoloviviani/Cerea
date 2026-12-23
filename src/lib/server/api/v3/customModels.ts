import type { ObjectId } from "mongodb";
import { findCustomModel, ownerFilter } from "#lib/server/customModels.ts";
import type { CustomModel } from "#lib/types/CustomModel.ts";
import { customModelId } from "#lib/utils/customModelId.ts";
import { ApiProblem } from "./problem.ts";

export const apiCustomModel = (row: CustomModel & { _id: ObjectId }) => ({
	id: customModelId(row._id.toString()),
	name: row.name,
	description: row.description ?? null,
	baseModelId: row.baseModelId,
	systemPrompt: row.systemPrompt,
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
});

/** The caller's own row. Another user's id is not found, as one that does not exist. */
export async function ownCustomModel(locals: App.Locals, id: string): Promise<CustomModel> {
	const row = await findCustomModel(ownerFilter(locals), id);
	if (!row) throw new ApiProblem("not_found", "Custom model not found.");
	return row;
}
