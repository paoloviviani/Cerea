/**
 * Projects: the collection.
 *
 * `GET` lists what the signed-in person owns or has been given. `POST` creates
 * one, fully configured — the create dialog sends the instructions and the
 * knowledge bases with the name, because a project with neither is just a
 * folder and everything that makes it a project was on the second screen.
 *
 * Linked knowledge bases are checked at write time: the owner must be able to
 * read each one (`assertOwnerCanReadLinks`, ADR 0137), as the composer attach
 * does. Retrieval still re-checks every *reader* on every turn, so a share
 * revoked later degrades exactly as before.
 */

import { isKeyOfUser } from "#lib/server/identity/personKey.ts";
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { KnowledgeError } from "#lib/server/knowledge/service.ts";
import { createProject } from "#lib/server/projectManage.ts";
import {
	knowledgeBaseId,
	listProjects,
	projectView,
	viewerPrincipals,
} from "#lib/server/projects.ts";

const create = z.object({
	name: z.string().trim().min(1).max(128),
	description: z.string().trim().max(500).default(""),
	instructions: z.string().max(20_000).default(""),
	knowledgeBaseIds: z.array(knowledgeBaseId).max(20).default([]),
	indexPastChats: z.boolean().default(false),
	// The past-chats embedder, chosen up front; "" is the deployment default.
	pastChatsEmbeddingModel: z.string().trim().max(200).default(""),
	retrievalLimit: z.number().int().min(1).max(20).default(6),
	// Defaults for new chats here. Optional throughout: absent means "fall
	// back to the app default". (`defaultMcpConnectorIds`, a project's connector
	// defaults, is retired with the per-chat selection it seeded; a client that
	// still sends it is ignored.)
	defaultWebSearch: z.boolean().optional(),
});

function requireUser(locals: App.Locals) {
	if (!locals.user) error(401, "Login required");
	return locals.user;
}

export const GET: RequestHandler = async ({ locals }) => {
	const user = requireUser(locals);
	const principals = await viewerPrincipals(user, locals.token);
	const projects = await listProjects(user._id, principals);
	const views = await Promise.all(
		projects.map((project) =>
			projectView({ project, owned: isKeyOfUser(project.userId, user) }, user._id)
		)
	);
	return json({ data: views });
};

export const POST: RequestHandler = async ({ locals, request }) => {
	const user = requireUser(locals);
	const parsed = create.safeParse(await request.json());
	if (!parsed.success) {
		error(400, parsed.error.issues[0]?.message ?? "That project is not valid.");
	}
	let project;
	try {
		project = await createProject(locals, user._id, parsed.data);
	} catch (err) {
		if (err instanceof KnowledgeError) error(err.status, err.message);
		throw err;
	}
	return json(await projectView({ project, owned: true }, user._id), { status: 201 });
};
