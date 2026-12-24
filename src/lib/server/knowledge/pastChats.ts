/**
 * The index of a project's past chats, as the project settings page shows it
 * and lets its owner repair it.
 *
 * Status is open to everyone who can see the project (counts and one plain
 * sentence, never a transcript). Reindex and Retry are the owner's, through
 * the same service calls a knowledge base's owner uses (`reindex`,
 * `retryDocument`), so the ownership rule is that of `reindexTarget`: a legacy
 * base some other member owns is refused there, not here.
 */

import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { knowledgeEnabled } from "#lib/server/knowledgeEnabled.ts";
import { indexErrorForUser } from "./indexError";
import type { PastChatsIndex, Project } from "#lib/types/Project.ts";

export async function pastChatsIndex(
	memoryBaseId: string | undefined,
	token?: string
): Promise<PastChatsIndex> {
	const { embeddingModelsFor, readConfig } = await import("./service");
	const [models, config] = await Promise.all([embeddingModelsFor(token), readConfig()]);
	const choice = { models: models ?? [], defaultModel: config.embeddingModel ?? null };
	if (!memoryBaseId || !ObjectId.isValid(memoryBaseId)) {
		return {
			state: "none",
			indexed: 0,
			indexing: 0,
			failed: 0,
			error: null,
			embeddingModel: null,
			embeddingChosen: false,
			...choice,
		};
	}
	const storeId = new ObjectId(memoryBaseId);
	const base = await collections.vectorStores.findOne(
		{ _id: storeId },
		{ projection: { embeddingModel: 1, embeddingChosen: 1 } }
	);
	const rows = await collections.knowledgeDocuments
		.find({ storeId }, { projection: { status: 1, error: 1 } })
		.toArray();
	let indexed = 0;
	let indexing = 0;
	let failed = 0;
	let error: string | null = null;
	for (const row of rows) {
		if (row.status === "ready") indexed++;
		else if (row.status === "failed") {
			failed++;
			error ??= indexErrorForUser(row.error) ?? null;
		} else indexing++;
	}
	const state =
		failed > 0 ? "failed" : indexing > 0 ? "indexing" : indexed > 0 ? "indexed" : "none";
	return {
		state,
		indexed,
		indexing,
		failed,
		error,
		embeddingModel: base?.embeddingModel || null,
		embeddingChosen: base?.embeddingChosen === true,
		...choice,
	};
}

/** The ids of the failed documents in a base, for Retry. */
export async function failedDocumentIds(memoryBaseId: string): Promise<string[]> {
	const rows = await collections.knowledgeDocuments
		.find({ storeId: new ObjectId(memoryBaseId), status: "failed" }, { projection: { _id: 1 } })
		.toArray();
	return rows.map((row) => row._id.toString());
}

function requireRepair(owned: boolean, what: string): asserts owned {
	if (!owned) error(403, `Only the project owner can ${what} past chats.`);
	if (!knowledgeEnabled()) error(404, "Knowledge bases are not turned on here.");
}

const SIGN_IN_AGAIN = "Sign out and sign back in through your organisation's sign-in to do this.";
const NOT_SEARCHABLE = "Past chats are not searchable in this project yet.";

/**
 * Reindex the past chats, or make the index now with the model the owner chose. Throws a
 * `KnowledgeError` as the knowledge service does.
 */
export async function reindexPastChats(
	{ project, owned }: { project: Project; owned: boolean },
	locals: App.Locals,
	// Read only once the caller is known to be allowed.
	embeddingModel: () => Promise<string | undefined>
): Promise<PastChatsIndex> {
	requireRepair(owned, "reindex");
	if (!locals.token) error(401, SIGN_IN_AGAIN);
	const model = await embeddingModel();
	if (!project.memoryBaseId) {
		// No index yet (it is made on the first turn): choosing a model on the
		// settings card makes it now, empty, with that model. Without a choice
		// there is nothing to do.
		if (model === undefined) error(404, NOT_SEARCHABLE);
		const { createMemoryBase } = await import("#lib/server/projects.ts");
		const id = await createMemoryBase(project, { embeddingModel: model, token: locals.token });
		return pastChatsIndex(id, locals.token);
	}
	const { callerFrom, reindex } = await import("#lib/server/knowledge/service.ts");
	await reindex(project.memoryBaseId, await callerFrom(locals), locals.token, {
		...(model !== undefined ? { embeddingModel: model } : {}),
	});
	return pastChatsIndex(project.memoryBaseId, locals.token);
}

/** Retry the failed documents of the index. */
export async function retryPastChats(
	{ project, owned }: { project: Project; owned: boolean },
	locals: App.Locals
): Promise<PastChatsIndex> {
	requireRepair(owned, "retry");
	if (!project.memoryBaseId) error(404, NOT_SEARCHABLE);
	if (!locals.token) error(401, SIGN_IN_AGAIN);
	const { callerFrom, retryDocument, reindexTarget } =
		await import("#lib/server/knowledge/service.ts");
	const caller = await callerFrom(locals);
	// The same owner rule as Reindex.
	await reindexTarget(project.memoryBaseId, caller);
	for (const id of await failedDocumentIds(project.memoryBaseId)) {
		await retryDocument(project.memoryBaseId, id, caller, locals.token);
	}
	return pastChatsIndex(project.memoryBaseId, locals.token);
}
