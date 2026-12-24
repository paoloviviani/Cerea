import { retryProjectFileEndpoint } from "#lib/api/v3/projectContent.ts";
import { fileItem, projectCall } from "#lib/server/api/v3/projects.ts";
import { projectFileViews, retryProjectFile } from "#lib/server/projectFiles.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

export const POST = apiRoute(retryProjectFileEndpoint, async ({ locals, params }) => {
	const { project, user, owned } = await requireProjectAccess(locals, params.id);
	const row = await projectCall(
		() =>
			retryProjectFile({
				project,
				id: params.fileId,
				userId: user._id,
				owned,
				token: locals.token ?? "",
			}),
		locals
	);
	const [view] = await projectFileViews([row], user._id, owned);
	return fileItem(locals, view);
});

export const fallback = apiMethodNotAllowed;
