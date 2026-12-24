/**
 * A project's files (ADR 0137; the UI says "Project files", the route keeps
 * the name it had as "context documents"): list them, add one.
 *
 * Open to everyone who can see the project, as its notes are; a project the
 * caller cannot see answers 404. One file per request, so the page can show
 * each file's own outcome and a refusal of the third does not discard the
 * first two. The answer to an add is the row as it stands (`pending`): the
 * reading and embedding finish behind it, and the page polls this list.
 *
 * A project whose context documents are not yet in its space is migrated here
 * first (`migrateProjectDocuments`: a no-op once done), and files waiting for a
 * token to be indexed are started with the caller's (`kickDeferredIndexing`).
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { logger } from "#lib/server/logger.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";
import {
	addFileToProject,
	openProjectFiles,
	ProjectFileError,
	projectFilesPage,
} from "#lib/server/projectFiles.ts";

export const GET: RequestHandler = async ({ locals, params }) => {
	const access = await requireProjectAccess(locals, params.id);
	const project = await openProjectFiles(access.project, locals.token);
	return json({ data: await projectFilesPage(project, access.user._id, access.owned) });
};

export const POST: RequestHandler = async ({ locals, params, request }) => {
	const access = await requireProjectAccess(locals, params.id);
	const form = await request.formData().catch(() => null);
	const file = form?.get("file");
	if (!(file instanceof File) || !file.name) error(400, "Send one file in the `file` field.");
	try {
		return json({ data: await addFileToProject(access, file, locals.token) }, { status: 201 });
	} catch (err) {
		if (err instanceof ProjectFileError) error(err.status, err.message);
		logger.error({ err }, "project_file_upload_failed");
		throw err;
	}
};
