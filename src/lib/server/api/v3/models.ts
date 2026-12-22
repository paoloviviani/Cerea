/** A model as `/api/v3` shows it: what the picker shows, and nothing about how it is reached. */
import { usableDefaultModel } from "#lib/server/defaultModel.ts";
import { authCondition } from "#lib/server/auth.ts";
import { hiddenModelIds } from "#lib/server/hiddenModels.ts";
import { defaultModel, type ProcessedModel } from "#lib/server/models.ts";
import { learnedEfforts } from "#lib/server/reasoningEffort.ts";
import { findSettings } from "#lib/server/settingsStore.ts";
import { visibleModels } from "#lib/server/visibleModels.ts";
import { storedSettings } from "./storedSettings.ts";
import { menuEfforts } from "#lib/utils/reasoningEfforts.ts";

export async function apiModels(locals: App.Locals) {
	const [shown, row] = await Promise.all([
		visibleModels(locals),
		findSettings(authCondition(locals)),
	]);
	const settings = storedSettings(row);
	const chosen = row ? await usableDefaultModel(locals, settings.activeModel) : defaultModel?.id;
	const hidden = new Set(hiddenModelIds());

	return shown.map((model: ProcessedModel) => {
		const reasoning = settings.reasoningOverrides?.[model.id] ?? model.supportsReasoning ?? false;
		return {
			id: model.id,
			name: model.displayName ?? model.name ?? model.id,
			description: model.description ?? null,
			abilities: {
				images: Boolean(settings.multimodalOverrides?.[model.id] ?? model.multimodal),
				tools: Boolean(settings.toolsOverrides?.[model.id] ?? model.supportsTools),
				reasoning,
				reasoningEfforts: reasoning
					? menuEfforts(model.reasoningEfforts, learnedEfforts(model.id))
					: [],
			},
			contextLength: model.contextLength ?? null,
			isDefault: model.id === chosen,
			unlisted: Boolean(model.unlisted) || (model.id !== defaultModel?.id && hidden.has(model.id)),
		};
	});
}
