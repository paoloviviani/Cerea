/** The web interface's custom models, over the public API. */
import type { z } from "zod";
import type {
	createCustomModelEndpoint,
	getCustomModelEndpoint,
	listCustomModelsEndpoint,
	updateCustomModelEndpoint,
} from "#lib/api/v3/customModels.ts";
import type { CustomModelView } from "#lib/types/CustomModel.ts";
import { apiV3, type ApiV3Options } from "#lib/utils/apiV3.ts";

type ApiCustomModel = z.output<typeof getCustomModelEndpoint.response>;
type Page = z.output<typeof listCustomModelsEndpoint.response>;
export type CustomModelInput = z.input<typeof createCustomModelEndpoint.body>;
export type CustomModelPatch = z.input<typeof updateCustomModelEndpoint.body>;

const view = ({
	id,
	name,
	description,
	baseModelId,
	systemPrompt,
}: ApiCustomModel): CustomModelView => ({
	id,
	name,
	...(description ? { description } : {}),
	baseModelId,
	systemPrompt,
});

const path = (id: string) => `/custom-models/${encodeURIComponent(id)}`;

export async function listCustomModels(
	options: Pick<ApiV3Options, "fetch" | "origin"> = {}
): Promise<CustomModelView[]> {
	const all: CustomModelView[] = [];
	let cursor: string | null = null;
	do {
		const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
		const page: Page = await apiV3<Page>(`/custom-models?limit=100${query}`, options);
		all.push(...page.items.map(view));
		cursor = page.nextCursor;
	} while (cursor);
	return all;
}

export const createCustomModel = async (body: CustomModelInput) =>
	view(await apiV3<ApiCustomModel>("/custom-models", { method: "POST", body }));

export const updateCustomModel = async (id: string, body: CustomModelPatch) =>
	view(await apiV3<ApiCustomModel>(path(id), { method: "PATCH", body }));

export const deleteCustomModel = (id: string) => apiV3(path(id), { method: "DELETE" });
