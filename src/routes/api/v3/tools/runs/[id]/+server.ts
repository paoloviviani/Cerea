import {
	deleteToolRunEndpoint,
	getToolRunEndpoint,
	type ToolRunDetailItem,
} from "#lib/api/v3/tools.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { entryItem, wireReader } from "#lib/server/api/v3/tools.ts";
import { deleteToolRun, getToolRun, readToolRunResult } from "#lib/server/tools/runs.ts";

const gone = () => new ApiProblem("not_found", "That entry no longer exists.");

export const GET = apiRoute(getToolRunEndpoint, async ({ locals, params, query }) => {
	const run = await getToolRun(signedIn(locals)._id, params.id);
	if (!run) throw gone();
	const stored = await readToolRunResult(run, query.result);
	if (!stored) return { run: entryItem(run) };
	const { mime, reader, ...payload } = stored.payload as typeof stored.payload & {
		reader?: string;
	};
	return {
		run: entryItem(run),
		result: {
			...payload,
			...wireReader(reader),
			...(mime ? { type: mime } : {}),
			name: run.name,
			key: stored.key,
		},
	} as ToolRunDetailItem;
});

export const DELETE = apiRoute(deleteToolRunEndpoint, async ({ locals, params }) => {
	if (!(await deleteToolRun(signedIn(locals)._id, params.id))) throw gone();
	return undefined;
});

export const fallback = apiMethodNotAllowed;
