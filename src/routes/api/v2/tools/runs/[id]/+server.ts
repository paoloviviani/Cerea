/**
 * One Tools history entry of the signed-in user.
 *
 * `GET`: the entry and a stored result (`?result=<key>`, default the latest) in the shape the tool's
 * own POST answers, so the page shows it as it showed the run.
 * `DELETE`: the entry, its file, its results and every cache row; a person's own only. Another
 * user's id answers 404, as an id that does not exist does.
 */
import { json, type RequestHandler } from "@sveltejs/kit";
import { requireAuth } from "$lib/server/api/utils/requireAuth";
import { deleteToolRun, getToolRun, readToolRunResult, toView } from "$lib/server/tools/runs";

const gone = () => json({ error: "That entry no longer exists." }, { status: 404 });

export const GET: RequestHandler = async ({ locals, params, url }) => {
	requireAuth(locals);
	if (!locals.user) return json({ error: "Sign in to see your history." }, { status: 401 });
	const run = await getToolRun(locals.user._id, params.id ?? "");
	if (!run) return gone();
	const stored = await readToolRunResult(run, url.searchParams.get("result") ?? undefined);
	return json({
		run: toView(run),
		result: stored ? { ...stored.payload, filename: run.name, key: stored.key } : null,
	});
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
	requireAuth(locals);
	if (!locals.user) return json({ error: "Sign in to manage your history." }, { status: 401 });
	return (await deleteToolRun(locals.user._id, params.id ?? "")) ? json({ deleted: true }) : gone();
};
