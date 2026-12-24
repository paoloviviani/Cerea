import { randomUUID } from "node:crypto";
import { addProjectFileEndpoint, listProjectFilesEndpoint } from "#lib/api/v3/projectContent.ts";
import { pageByCreation } from "#lib/server/api/v3/arrayPage.ts";
import { fileItem, projectCall } from "#lib/server/api/v3/projects.ts";
import { addFileToProject, openProjectFiles, projectFilesPage } from "#lib/server/projectFiles.ts";
import { takeUploadBytes } from "#lib/server/uploads/userUploads.ts";
import { PROJECT_DOCUMENTS_MAX_CHARS, PROJECT_FILE_MAX_MB } from "#lib/types/Memory.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

export const GET = apiRoute(listProjectFilesEndpoint, async ({ locals, params, query }) => {
	const access = await requireProjectAccess(locals, params.id);
	const project = await openProjectFiles(access.project, locals.token);
	const { documents, maxFileMb, ...totals } = await projectFilesPage(
		project,
		access.user._id,
		access.owned
	);
	return {
		...pageByCreation(
			`project-files:${params.id}`,
			documents.map((file) => fileItem(locals, file)),
			query
		),
		...totals,
		maxFileBytes: maxFileMb * 1024 * 1024,
		maxPinnedChars: PROJECT_DOCUMENTS_MAX_CHARS,
	};
});

export const POST = apiRoute(addProjectFileEndpoint, async ({ locals, params, body }) => {
	const access = await requireProjectAccess(locals, params.id);
	// A key of this call alone, so no other call shares the claim: one upload serves one add.
	const taken = await takeUploadBytes(
		access.user._id,
		[body.uploadId],
		access.project._id,
		`project:${access.project._id}:${randomUUID()}`,
		PROJECT_FILE_MAX_MB * 1024 * 1024,
		[undefined, "knowledge"]
	);
	let added = false;
	try {
		const [upload] = taken.files;
		const file = new File([new Uint8Array(await upload.read())], upload.name, {
			type: upload.mime,
		});
		const result = await projectCall(() => addFileToProject(access, file, locals.token), locals);
		added = true;
		await taken.confirm();
		return {
			file: fileItem(locals, result.document),
			count: result.count,
			usedChars: result.usedChars,
		};
	} finally {
		if (!added) await taken.release();
	}
});

export const fallback = apiMethodNotAllowed;
