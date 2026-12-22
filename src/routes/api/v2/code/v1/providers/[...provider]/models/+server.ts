import { providersModels } from "#lib/codeContract.ts";
import { withWorkspaceFallback } from "#lib/server/code/panel/errors.ts";
import { providerEngine } from "#lib/server/code/panel/providers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { filterModels } from "#lib/server/code/modelPolicy.ts";
import type { CodeProviderModel } from "#lib/types/CodeAgent.ts";

export const GET = codeRoute(providersModels, async (ctx) => {
	const provider = providerEngine(ctx.device, ctx.params.provider);
	const { workspace } = ctx.query(["workspace"]);
	const listed = await withWorkspaceFallback(workspace, (workspaceArgs) =>
		ctx.link.backendModels({ backend: provider, ...workspaceArgs })
	);
	const { models, hidden: hiddenHere } = filterModels(ctx.device, listed.models);
	// The agent filters by its own policy first and reports what it removed; whatever Cerea removes
	// on top is the defence-in-depth remainder.
	const hidden = (listed.hidden ?? 0) + hiddenHere;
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
