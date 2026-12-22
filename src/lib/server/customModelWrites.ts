/**
 * Creating, changing and deleting a user's custom models, for `/api/v2/custom-models` and
 * `/api/v3/custom-models`. The caller checks the input's shape and the owner; a refusal here is
 * an `error()` both know how to answer.
 */
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { assertBaseModel, isDuplicateKey } from "#lib/server/customModelApi.ts";
import { findCustomModel, ownerFilter } from "#lib/server/customModels.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { defaultModel, models } from "#lib/server/models.ts";
import { CUSTOM_MODEL_MAX_PER_OWNER, type CustomModel } from "#lib/types/CustomModel.ts";
import { customModelId } from "#lib/utils/customModelId.ts";

export interface CustomModelFields {
	name: string;
	baseModelId: string;
	systemPrompt: string;
	/** Empty or null means none. */
	description?: string | null;
}

const NAME_TAKEN = "You already have a custom model with that name.";

export async function createCustomModel(
	locals: App.Locals,
	{ name, baseModelId, systemPrompt, description }: CustomModelFields
): Promise<CustomModel> {
	await assertBaseModel(locals, baseModelId);

	const owner = ownerFilter(locals);
	if (
		(await collections.customModels.countDocuments(owner as never)) >= CUSTOM_MODEL_MAX_PER_OWNER
	) {
		error(400, `You can keep up to ${CUSTOM_MODEL_MAX_PER_OWNER} custom models.`);
	}
	const nameKey = name.toLowerCase();
	if (await collections.customModels.findOne({ ...owner, nameKey } as never)) {
		error(409, NAME_TAKEN);
	}

	const now = new Date();
	const row: CustomModel = {
		_id: new ObjectId(),
		...(locals.user
			? { userId: await writeOwnerKey(locals.user._id) }
			: { sessionId: locals.sessionId }),
		name,
		nameKey,
		baseModelId,
		systemPrompt,
		...(description ? { description } : {}),
		createdAt: now,
		updatedAt: now,
	};
	try {
		await collections.customModels.insertOne(row);
	} catch (err) {
		if (isDuplicateKey(err)) error(409, NAME_TAKEN);
		throw err;
	}
	return row;
}

/** `row` is the caller's own, looked up through their owner filter. Only the named fields change. */
export async function updateCustomModel(
	locals: App.Locals,
	row: CustomModel,
	{ name, baseModelId, systemPrompt, description }: Partial<CustomModelFields>
): Promise<CustomModel> {
	// Re-checked only when it changes: a base that has since left the catalogue
	// must not stop somebody renaming the model or editing its prompt.
	if (baseModelId !== undefined && baseModelId !== row.baseModelId) {
		await assertBaseModel(locals, baseModelId);
	}
	const owner = ownerFilter(locals);
	if (name !== undefined && name.toLowerCase() !== row.nameKey) {
		const clash = await collections.customModels.findOne({
			...owner,
			nameKey: name.toLowerCase(),
			_id: { $ne: row._id },
		} as never);
		if (clash) error(409, NAME_TAKEN);
	}

	const $set: Record<string, unknown> = { updatedAt: new Date() };
	const $unset: Record<string, ""> = {};
	if (name !== undefined) {
		$set.name = name;
		$set.nameKey = name.toLowerCase();
	}
	if (baseModelId !== undefined) $set.baseModelId = baseModelId;
	if (systemPrompt !== undefined) $set.systemPrompt = systemPrompt;
	if (description !== undefined) {
		if (description) $set.description = description;
		else $unset.description = "";
	}
	try {
		await collections.customModels.updateOne(
			{ _id: row._id, ...owner } as never,
			Object.keys($unset).length ? { $set, $unset } : { $set }
		);
	} catch (err) {
		if (isDuplicateKey(err)) error(409, NAME_TAKEN);
		throw err;
	}
	const updated = await findCustomModel(owner, row._id.toString());
	if (!updated) error(404, "Custom model not found.");
	return updated;
}

export async function deleteCustomModel(locals: App.Locals, row: CustomModel): Promise<void> {
	const owner = ownerFilter(locals);
	const id = customModelId(row._id.toString());
	await collections.customModels.deleteOne({ _id: row._id, ...owner } as never);

	// What was on it moves to its base, so a conversation keeps working and the
	// picker shows the base rather than an id nothing can resolve. A base that
	// has itself left the catalogue falls to the deployment default.
	const fallback = models.some((m) => m.id === row.baseModelId)
		? row.baseModelId
		: defaultModel?.id;
	if (fallback) {
		await collections.conversations.updateMany({ ...ownerCondition(locals), model: id } as never, {
			$set: { model: fallback },
		});
		await collections.settings.updateMany({ ...owner, activeModel: id } as never, {
			$set: { activeModel: fallback },
		});
	}
}
