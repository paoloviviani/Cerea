/**
 * One project: read it, change it, delete it.
 *
 * Only the owner may change or delete. Somebody a project was shared with can
 * read it and start conversations in it — that is what the share is for — but
 * its instructions and its knowledge bases are the owner's, and a shared
 * editor would be able to redirect every future conversation in it.
 *
 * Deleting a project deletes the owner's chats in it (everything a deleted
 * conversation leaves behind goes too), its past-chats knowledge base, notes and
 * context documents. `?keepChats=1` detaches the chats instead: they keep
 * existing and appear in the ordinary chat list. Other members' chats in a
 * shared project are always detached, never deleted. Attached knowledge bases
 * are gateway resources with their own owner and are never touched.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { deleteProject, updateProject } from "#lib/server/projectManage.ts";
import {
	knowledgeBaseId,
	projectAccess,
	projectView,
	viewerPrincipals,
} from "#lib/server/projects.ts";

const patch = z.object({
	name: z.string().trim().min(1).max(128).optional(),
	description: z.string().trim().max(500).optional(),
	instructions: z.string().max(20_000).optional(),
	knowledgeBaseIds: z.array(knowledgeBaseId).max(20).optional(),
	indexPastChats: z.boolean().optional(),
	retrievalLimit: z.number().int().min(1).max(20).optional(),
	defaultWebSearch: z.boolean().optional(),
});

function requireUser(locals: App.Locals) {
	if (!locals.user) error(401, "Login required");
	return locals.user;
}

export const GET: RequestHandler = async ({ locals, params }) => {
	const user = requireUser(locals);
	const principals = await viewerPrincipals(user, locals.token);
	const access = await projectAccess(params.id as string, user._id, principals);
	if (!access) error(404, "No such project.");
	return json(await projectView(access, user._id));
};

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	const user = requireUser(locals);
	const principals = await viewerPrincipals(user, locals.token);
	const access = await projectAccess(params.id as string, user._id, principals);
	if (!access) error(404, "No such project.");
	if (!access.owned) error(403, "Only the person who created a project can change it.");

	const parsed = patch.safeParse(await request.json());
	if (!parsed.success) {
		error(400, parsed.error.issues[0]?.message ?? "That change is not valid.");
	}
	const updated = await updateProject(locals, access.project, parsed.data);
	return json(await projectView({ project: updated, owned: true }, user._id));
};

export const DELETE: RequestHandler = async ({ locals, params, url }) => {
	const user = requireUser(locals);
	const principals = await viewerPrincipals(user, locals.token);
	const access = await projectAccess(params.id as string, user._id, principals);
	if (!access) error(404, "No such project.");
	if (!access.owned) error(403, "Only the person who created a project can delete it.");
	const keepChats = ["1", "true"].includes(url.searchParams.get("keepChats") ?? "");
	// `?memory=delete` is accepted and ignored: the past-chats base is always
	// deleted now, and an older client may still send it.
	await deleteProject(locals, access.project, keepChats);
	return new Response(null, { status: 204 });
};
