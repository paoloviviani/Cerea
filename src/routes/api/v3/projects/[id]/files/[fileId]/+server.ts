import {
	deleteProjectFileEndpoint,
	updateProjectFileEndpoint,
} from "#lib/api/v3/projectContent.ts";
import { fileItem, projectCall } from "#lib/server/api/v3/projects.ts";
import { projectFileViews, removeProjectFile, setFilePinned } from "#lib/server/projectFiles.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

export const PATCH = apiRoute(updateProjectFileEndpoint, async ({ locals, params, body }) => {
	const { project, user, owned } = await requireProjectAccess(locals, params.id);
	const row = await projectCall(() =>
		setFilePinned({ project, id: params.fileId, pinned: body.pinned, userId: user._id, owned })
	);
	const [view] = await projectFileViews([row], user._id, owned);
	return fileItem(locals, view);
});

export const DELETE = apiRoute(deleteProjectFileEndpoint, async ({ locals, params }) => {
	const { project, user, owned } = await requireProjectAccess(locals, params.id);
	await projectCall(() =>
		removeProjectFile({ project, id: params.fileId, userId: user._id, owned })
	);
	return undefined;
});

export const fallback = apiMethodNotAllowed;
