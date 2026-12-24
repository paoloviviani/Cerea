import { shareProjectEndpoint, unshareProjectEndpoint } from "#lib/api/v3/projectContent.ts";
import { projectItem, requireOwner } from "#lib/server/api/v3/projects.ts";
import { addProjectShare, removeProjectShare } from "#lib/server/projectManage.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

export const POST = apiRoute(shareProjectEndpoint, async ({ locals, params, body }) => {
	const access = await requireProjectAccess(locals, params.id);
	requireOwner(access, "share");
	// Lower-cased, as it is compared against the viewer's own address. Group names are the
	// directory's strings and are not folded.
	const project = await addProjectShare(
		access.project,
		body.kind === "user"
			? { kind: "user", email: body.email.toLowerCase(), createdAt: new Date() }
			: { kind: "group", name: body.name, createdAt: new Date() }
	);
	return projectItem({ project, owned: true }, access.user._id);
});

export const DELETE = apiRoute(unshareProjectEndpoint, async ({ locals, params, query }) => {
	const access = await requireProjectAccess(locals, params.id);
	requireOwner(access, "share");
	const project = await removeProjectShare(access.project, query.kind, query.principal);
	return projectItem({ project, owned: true }, access.user._id);
});

export const fallback = apiMethodNotAllowed;
