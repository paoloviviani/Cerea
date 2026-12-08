/**
 * One project file: pin or unpin it (`PATCH { pinned }`), or remove it.
 *
 * Only the person who added the file (or, for one the assistant wrote, the
 * member whose chat it was written in) and the project's owner may do either;
 * any other member gets 403 (ADR 0137). The id is matched together with the
 * project's own space, so one from another project is a 404.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { requireProjectAccess } from "$lib/server/projects";
import {
	ProjectFileError,
	projectFileViews,
	removeProjectFile,
	setFilePinned,
} from "$lib/server/projectFiles";

const patch = z.object({ pinned: z.boolean() });

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	const { project, user, owned } = await requireProjectAccess(locals, params.id);
	const parsed = patch.safeParse(await request.json().catch(() => null));
	if (!parsed.success)
		error(400, "Say whether to pin or unpin the file: { pinned: true | false }.");
	try {
		const row = await setFilePinned({
			project,
			id: params.docId as string,
			pinned: parsed.data.pinned,
			userId: user._id,
			owned,
		});
		const [view] = await projectFileViews([row], user._id, owned);
		return json({ data: view });
	} catch (err) {
		if (err instanceof ProjectFileError) error(err.status, err.message);
		throw err;
	}
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
	const { project, user, owned } = await requireProjectAccess(locals, params.id);
	try {
		await removeProjectFile({ project, id: params.docId as string, userId: user._id, owned });
	} catch (err) {
		if (err instanceof ProjectFileError) error(err.status, err.message);
		throw err;
	}
	return new Response(null, { status: 204 });
};
