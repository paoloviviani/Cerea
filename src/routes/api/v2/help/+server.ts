import { json } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { getHelpKbStats, searchHelpKb } from "#lib/server/help/search.ts";
import { listAvailableHelpModels } from "#lib/server/help/ask.ts";

export const GET: RequestHandler = async ({ url }) => {
	const query = url.searchParams.get("q") ?? "";
	const category = url.searchParams.get("category") ?? undefined;
	const component = url.searchParams.get("component") ?? undefined;
	const rawLimit = Number(url.searchParams.get("limit") ?? "12");
	const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 30) : 12;

	const results = searchHelpKb(query, { category, component, limit });
	const stats = getHelpKbStats();
	const models = listAvailableHelpModels();

	return json({
		query,
		results,
		stats,
		models,
	});
};
