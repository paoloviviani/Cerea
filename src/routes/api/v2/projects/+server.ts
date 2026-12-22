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

import { isKeyOfUser, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { KnowledgeError, validateEmbeddingChoice } from "#lib/server/knowledge/service.ts";
import { rejectMemoryBases } from "#lib/server/knowledge/memoryBases.ts";
import {
	assertOwnerCanReadLinks,
	knowledgeBaseId,
	listProjects,
	projectView,
	viewerPrincipals,
} from "#lib/server/projects.ts";
import type { Project } from "#lib/types/Project.ts";
import { ObjectId } from "mongodb";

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
	await rejectMemoryBases(parsed.data.knowledgeBaseIds);
	await assertOwnerCanReadLinks(parsed.data.knowledgeBaseIds, locals);
	let pastChatsEmbeddingModel = "";
	if (parsed.data.indexPastChats && parsed.data.pastChatsEmbeddingModel) {
		try {
			pastChatsEmbeddingModel = await validateEmbeddingChoice(
				parsed.data.pastChatsEmbeddingModel,
				locals.token
			);
		} catch (err) {
			if (err instanceof KnowledgeError) error(err.status, err.message);
			throw err;
		}
	}
	const now = new Date();
	const project: Project = {
		_id: new ObjectId(),
		userId: await writeOwnerKey(user._id),
		name: parsed.data.name,
		description: parsed.data.description,
		instructions: parsed.data.instructions,
		knowledgeBaseIds: parsed.data.knowledgeBaseIds,
		indexPastChats: parsed.data.indexPastChats,
		...(pastChatsEmbeddingModel ? { pastChatsEmbeddingModel } : {}),
		retrievalLimit: parsed.data.retrievalLimit,
		...(parsed.data.defaultWebSearch !== undefined
			? { defaultWebSearch: parsed.data.defaultWebSearch }
			: {}),
		shares: [],
		createdAt: now,
		updatedAt: now,
	};
	await collections.projects.insertOne(project);
	return json(await projectView({ project, owned: true }, user._id), { status: 201 });
};
