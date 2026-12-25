/**
 * The model that writes chat titles, chosen under Administration -> Assistant
 * -> Model for titles. Site-wide, administrator only; only public models may be
 * chosen, and "automatic" (null) means each chat's own model.
 *
 * Stored in the chat's own `config` collection like the instructions.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { config } from "#lib/server/config.ts";
import { logger } from "#lib/server/logger.ts";
import { requireAdmin } from "#lib/server/admin.ts";
import { allowedForTitles, chosenTitleModel, storedTitleModel } from "#lib/server/titleModel.ts";
import { appConfig } from "#lib/server/appConfig.ts";

async function catalogue() {
	const { ensureModelsFresh } = await import("#lib/server/models.ts");
	// Visibility may have just changed in the gateway. A failed refresh keeps the
	// catalogue in force, so a gateway that is down does not break the page.
	return ensureModelsFresh();
}

const nameOf = (m: { id: string; name?: string; displayName?: string }) =>
	m.displayName || m.name || m.id;

async function status() {
	const models = await catalogue();
	const chosen = chosenTitleModel(models);
	return {
		model: chosen?.id ?? null,
		/** A saved choice that does not apply: gone, or not public. */
		unused_model: chosen ? null : storedTitleModel(),
		available_models: models.filter(allowedForTitles).map((m) => ({
			id: m.id,
			name: nameOf(m),
			reasoning: m.supportsReasoning === true,
		})),
		configurable: appConfig.ENABLE_CONFIG_MANAGER,
	};
}

export const GET: RequestHandler = async ({ locals }) => {
	await requireAdmin(locals);
	return json(await status());
};

export const PUT: RequestHandler = async ({ locals, request }) => {
	const admin = await requireAdmin(locals);
	if (!appConfig.ENABLE_CONFIG_MANAGER) {
		error(
			409,
			"This deployment stores configuration in the environment only " +
				"(ENABLE_CONFIG_MANAGER is not true): set TITLE_MODEL there instead."
		);
	}
	const body = (await request.json().catch(() => null)) as { model?: unknown } | null;
	if (!body || typeof body !== "object" || !("model" in body)) {
		error(400, "Send {model: <model id> | null}. A null model means automatic.");
	}
	const raw = body.model;
	if (raw !== null && typeof raw !== "string") error(400, "model must be a model id or null.");
	const model = typeof raw === "string" ? raw.trim() : "";
	if (model) {
		const found = (await catalogue()).find((m) => m.id === model);
		if (!found) error(400, `${model} is not a chat model in this deployment's catalogue.`);
		if (!allowedForTitles(found)) {
			error(400, `${nameOf(found)} is not a public model. Choose a public one for titles.`);
		}
	}
	await config.set("TITLE_MODEL", model);
	logger.info({ model: model || null, admin: admin.email }, "title_model_changed");
	return json(await status());
};
