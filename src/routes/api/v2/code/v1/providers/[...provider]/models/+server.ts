import { providersModels } from "#lib/codeContract.ts";
import { engineModels, providerEngine } from "#lib/server/code/panel/providers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import type { CodeProviderModel } from "#lib/types/CodeAgent.ts";

export const GET = codeRoute(providersModels, async (ctx) => {
	const provider = providerEngine(ctx.device, ctx.params.provider);
	const { workspace } = ctx.query(["workspace"]);
	const { models, hidden } = await engineModels(ctx.link, ctx.device, provider, workspace);
	const mapped: CodeProviderModel[] = models.map((model) => ({
		id: model.id,
		label: model.label,
		...(model.isDefault ? { isDefault: true } : {}),
		// Only an affirmed true maps: absent or false means unknown or not multimodal, and the
		// composer's image affordance fails closed.
		...(model.images ? { images: true } : {}),
		...(model.efforts?.length ? { efforts: model.efforts } : {}),
	}));
	// `hidden` lets the pill say why the list is short rather than look broken.
	return { models: mapped, hidden };
});

export const fallback = codeFallback;
