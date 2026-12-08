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
import { collections } from "$lib/server/database";
import { logger } from "$lib/server/logger";
import { requireProjectAccess } from "$lib/server/projects";
import {
	addProjectFile,
	kickDeferredIndexing,
	ProjectFileError,
	projectFilesPage,
	projectFileViews,
} from "$lib/server/projectFiles";
import { migrateProjectDocuments } from "$lib/server/projectFilesMigration";

export const GET: RequestHandler = async ({ locals, params }) => {
	const access = await requireProjectAccess(locals, params.id);
	let { project } = access;
	if (await migrateProjectDocuments(project).catch(() => 0)) {
		project = (await collections.projects.findOne({ _id: project._id })) ?? project;
	}
	void kickDeferredIndexing(project, locals.token).catch((err) =>
		logger.warn({ err }, "project_deferred_indexing_failed")
	);
	return json({ data: await projectFilesPage(project, access.user._id, access.owned) });
};

export const POST: RequestHandler = async ({ locals, params, request }) => {
	const access = await requireProjectAccess(locals, params.id);
	const { user } = access;
	const form = await request.formData().catch(() => null);
	const file = form?.get("file");
	if (!(file instanceof File) || !file.name) error(400, "Send one file in the `file` field.");
	try {
		// Unmigrated context documents first, so the quota and the duplicate check see them.
		await migrateProjectDocuments(access.project).catch(() => 0);
		const project =
			(await collections.projects.findOne({ _id: access.project._id })) ?? access.project;
		const row = await addProjectFile({ project, file, userId: user._id, token: locals.token });
		const [view] = await projectFileViews([row], user._id, access.owned);
		const page = await projectFilesPage(
			(await collections.projects.findOne({ _id: project._id })) ?? project,
			user._id,
			access.owned
		);
		return json(
			{ data: { document: view, usedChars: page.usedChars, count: page.count } },
			{ status: 201 }
		);
	} catch (err) {
		if (err instanceof ProjectFileError) error(err.status, err.message);
		logger.error({ err }, "project_file_upload_failed");
		throw err;
	}
};
