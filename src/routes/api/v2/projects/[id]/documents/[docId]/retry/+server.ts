/**
 * Read and index a project file that failed, again: the same claim and queue as
 * a knowledge base's Retry. The file's uploader or the project's owner.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { KnowledgeError } from "$lib/server/knowledge/service";
import { requireProjectAccess } from "$lib/server/projects";
import { ProjectFileError, projectFileViews, retryProjectFile } from "$lib/server/projectFiles";

export const POST: RequestHandler = async ({ locals, params }) => {
	const { project, user, owned } = await requireProjectAccess(locals, params.id);
	try {
		const row = await retryProjectFile({
			project,
			id: params.docId as string,
			userId: user._id,
			owned,
			token: locals.token ?? "",
		});
		const [view] = await projectFileViews([row], user._id, owned);
		return json({ data: view });
	} catch (err) {
		if (err instanceof ProjectFileError || err instanceof KnowledgeError) {
			error(err.status, err.message);
		}
		throw err;
	}
};
