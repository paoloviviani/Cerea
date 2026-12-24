/**
 * Projects: access, standing context, and retrieval over their own past chats.
 *
 * Read `#lib/types/Project.ts` first — it carries why a project lives here rather
 * than in the gateway, and why sharing is decided against the *viewer's* own
 * identity. This file is the machinery.
 *
 * ## Three things that are easy to get wrong
 *
 * **Retrieval runs as the viewer, never as the owner.** Every search goes
 * through the gateway with the reader's own token, so a project shared with a
 * colleague retrieves only from bases that colleague can already read. The
 * knowledge bases are named here by id and their access is not this
 * application's to decide.
 *
 * **Failure to retrieve does not fail the turn.** A base still indexing, an
 * embedding provider that is down, a base whose share was revoked — each of
 * these degrades to an ordinary answer, logged as `project_retrieval_degraded`.
 * The gateway makes the same judgement, for the same reason: a
 * slightly worse answer beats no answer. It is logged rather than silent
 * because "the assistant stopped using my documents" is otherwise undebuggable.
 *
 * **Indexing a conversation is idempotent by handle.** The transcript is
 * written under `source_ref = chat:conversation:<id>`, and re-posting that
 * handle replaces the document rather than adding another copy. A conversation
 * grows one turn at a time; without this a ten-turn thread would leave ten
 * overlapping transcripts in the base and every search would return all of
 * them.
 *
 * **The memory base belongs to the project, not to whoever spoke first.** It
 * is created owned by the project's owner, and read and written *as its own
 * owner* by everyone the project is shared with: a member's conversation is
 * in a workspace they were given, and "everyone who can see a project sees
 * every conversation in it" already holds for the transcripts. Nobody gets a
 * share on the base itself, so unsharing the project ends a member's access
 * to the memory with no second thing to revoke. Only the server ever sets
 * `Project.memoryBaseId`, which is what makes acting as the base's owner safe.
 */

import { INDEX_SENTENCES } from "#lib/server/knowledge/indexSentences.ts";
import {
	hasOwnerKey,
	isKeyOfUser,
	ownerFilterValue,
	ownerKeysFor,
	userIdOfOwner,
} from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { sharingEmailFor } from "#lib/server/identity/sharingEmail.ts";
import { ObjectId } from "mongodb";
import { error } from "@sveltejs/kit";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { gateway, type GatewayGroup, type GatewaySearchHit } from "#lib/server/gatewayServer.ts";
import { knowledgeEnabled } from "#lib/server/knowledgeEnabled.ts";
import {
	CONVERSATION_SOURCE_PREFIX,
	conversationSourceRef,
} from "#lib/server/knowledge/deleteDerived.ts";
import { rejectMemoryBases, withoutMemoryBases } from "#lib/server/knowledge/memoryBases.ts";
import {
	callerFrom,
	ownerCaller,
	reachableStores,
	searchBase,
	type Caller,
} from "#lib/server/knowledge/service.ts";
import type { Project, ProjectView } from "#lib/types/Project.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { User } from "#lib/types/User.ts";
import { isAcknowledgement } from "#lib/server/retrievalSkip.ts";
import { fenceRetrievedPassages } from "#lib/server/textGeneration/untrusted.ts";

/** How a viewer is named in a share: their address, and their groups. */
export interface ViewerPrincipals {
	email?: string;
	groups: string[];
}

/**
 * The name a knowledge base travels under, since ADR 0070: one of this chat's
 * own store ids, 24 hex characters. It was a gateway uuid once, and the routes
 * still asking for that reject every base the Knowledge screen lists before
 * the project is even touched.
 */
export const knowledgeBaseId = z
	.string()
	.regex(/^[0-9a-f]{24}$/, "That knowledge base id is not one of this chat's store ids.");

/**
 * The viewer's own groups, as the gateway reports them for their token.
 *
 * `GET /v1/billing/groups` is the only group list a bearer token can read, and
 * it deliberately reports the caller's own memberships and nothing else
 * (ADR 0061). That is exactly enough to decide "is this project shared with a
 * group I am in", and it is why deciding it needs no privileged surface.
 *
 * An unreachable gateway yields no groups rather than an error: the effect is
 * that group-shared projects are briefly invisible, which is the safe
 * direction to fail.
 */
export async function viewerPrincipals(
	user: User | undefined,
	token: string | undefined
): Promise<ViewerPrincipals> {
	const principals: ViewerPrincipals = { groups: [] };
	const email = await sharingEmailFor(user);
	if (email) principals.email = email.toLowerCase();
	if (!token) return principals;
	try {
		const answer = await gateway.get<{ data: GatewayGroup[] }>(token, "billing/groups");
		principals.groups = answer.data.map((group) => group.name);
	} catch (err) {
		logger.info({ err }, "project_groups_unavailable: group-shared projects will not be listed");
	}
	return principals;
}

/** The Mongo clause matching projects shared with this viewer. */
function sharedClause(principals: ViewerPrincipals): Record<string, unknown>[] {
	const clauses: Record<string, unknown>[] = [];
	if (principals.email) {
		clauses.push({ shares: { $elemMatch: { kind: "user", email: principals.email } } });
	}
	if (principals.groups.length > 0) {
		clauses.push({
			shares: { $elemMatch: { kind: "group", name: { $in: principals.groups } } },
		});
	}
	return clauses;
}

/**
 * Projects this person owns or has been given, newest activity first: the first 200, or the page
 * of `limit` that follows `after` in that order.
 */
export async function listProjects(
	userId: User["_id"],
	principals: ViewerPrincipals,
	{ after, limit = 200 }: { after?: { updatedAt: Date; id: ObjectId }; limit?: number } = {}
): Promise<Project[]> {
	const clauses: Record<string, unknown>[] = [
		{ userId: await ownerFilterValue(userId) },
		...sharedClause(principals),
	];
	const older = after && {
		$or: [
			{ updatedAt: { $lt: after.updatedAt } },
			{ updatedAt: after.updatedAt, _id: { $lt: after.id } },
		],
	};
	return collections.projects
		.find(older ? { $and: [{ $or: clauses }, older] } : { $or: clauses })
		.sort({ updatedAt: -1, _id: -1 })
		.limit(limit)
		.toArray();
}

export interface ProjectAccess {
	project: Project;
	owned: boolean;
}

/**
 * One project, if this person may see it.
 *
 * `null` for both "does not exist" and "not shared with you", deliberately: a
 * project id is guessable in the sense that any id is, and distinguishing the
 * two would confirm that somebody else's project exists.
 */
export async function projectAccess(
	id: string,
	userId: User["_id"],
	principals: ViewerPrincipals
): Promise<ProjectAccess | null> {
	if (!ObjectId.isValid(id)) return null;
	const project = await collections.projects.findOne({ _id: new ObjectId(id) });
	if (!project) return null;
	if (hasOwnerKey(await ownerKeysFor(userId), project.userId)) return { project, owned: true };
	const shared = project.shares.some((share) =>
		share.kind === "user"
			? principals.email !== undefined && share.email === principals.email
			: principals.groups.includes(share.name)
	);
	return shared ? { project, owned: false } : null;
}

/**
 * The project of a request, for a route open to everyone who can see it —
 * 401 without an account, 404 (never 403) for a project that is not theirs, as
 * `projectAccess` explains. Routes that only the owner may use check `owned`
 * themselves.
 */
export async function requireProjectAccess(
	locals: App.Locals,
	id: string | undefined
): Promise<ProjectAccess & { user: User }> {
	if (!locals.user) error(401, "Login required");
	const principals = await viewerPrincipals(locals.user, locals.token);
	const access = await projectAccess(id as string, locals.user._id, principals);
	if (!access) error(404, "No such project.");
	return { ...access, user: locals.user };
}

/**
 * The conversation's project, if the person running this turn may still see it.
 * The re-check behind everything the *members* write into the prompt (project
 * memory, context documents): reading a project's instructions after a share was
 * withdrawn is a stale convenience, but sending what other members wrote into a
 * former member's prompt is not. `undefined` rather than throwing: this is on
 * the generation path.
 */
export async function projectForMember(
	projectId: ObjectId | undefined,
	locals: App.Locals | undefined
): Promise<Project | undefined> {
	const user = locals?.user;
	if (!projectId || !user) return undefined;
	try {
		const project = await collections.projects.findOne({ _id: projectId });
		if (!project) return undefined;
		if (isKeyOfUser(project.userId, user)) return project;
		const principals = await viewerPrincipals(user, locals?.token);
		const access = await projectAccess(projectId.toString(), user._id, principals);
		return access?.project;
	} catch (err) {
		logger.warn({ err: String(err) }, "project_member_access_degraded: continuing without it");
		return undefined;
	}
}

/**
 * The conversation's project, if its project memory may be used this turn:
 * the deployment flag is on, the conversation belongs to a project, and the
 * person running it is still its owner or someone it is shared with.
 *
 * The membership re-check is what separates this from `projectContext`, which
 * trusts the conversation's `projectId`: reading a project's instructions after
 * a share was withdrawn is a stale convenience, but *writing* into every
 * member's prompt after it was withdrawn is not, and the block carries what
 * the other members wrote. One answer for both the block and the tools, so
 * they cannot disagree. `undefined` rather than throwing: this is on the
 * generation path.
 */
export async function projectForMemory(
	projectId: ObjectId | undefined,
	locals: App.Locals | undefined
): Promise<Project | undefined> {
	if (!projectId || !locals?.user) return undefined;
	const { memoryEnabled } = await import("#lib/server/memoryEnabled.ts");
	if (!memoryEnabled()) return undefined;
	return projectForMember(projectId, locals);
}

/**
 * The conversation's project, if the assistant may write to its files this turn: the knowledge
 * switch is on and the person running the turn is still the owner or someone it is shared with.
 * A project has no read-only role (everyone who can see it can add files and notes), so "member" is
 * the whole rule; it is re-checked each turn, so a withdrawn share stops the tools.
 */
export async function projectForFiles(
	projectId: ObjectId | undefined,
	locals: App.Locals | undefined
): Promise<Project | undefined> {
	if (!projectId || !locals?.user) return undefined;
	const { knowledgeEnabled } = await import("#lib/server/knowledgeEnabled.ts");
	if (!knowledgeEnabled()) return undefined;
	return projectForMember(projectId, locals);
}

export async function projectView(access: ProjectAccess, viewerId: OwnerKey): Promise<ProjectView> {
	const { project, owned } = access;
	// Chats are listed per author: the viewer's own are counted, the rest only
	// as a number (never titles or ids).
	const [conversationCount, totalCount] = await Promise.all([
		collections.conversations.countDocuments({
			projectId: project._id,
			userId: await ownerFilterValue(viewerId),
		}),
		collections.conversations.countDocuments({ projectId: project._id }),
	]);
	return {
		id: project._id.toString(),
		name: project.name,
		description: project.description ?? "",
		instructions: project.instructions,
		// Memory bases are not attachable; existing data may still hold one.
		knowledgeBaseIds: await withoutMemoryBases(project.knowledgeBaseIds),
		indexPastChats: project.indexPastChats,
		hasMemory: Boolean(project.memoryBaseId),
		retrievalLimit: project.retrievalLimit,
		...(typeof project.defaultWebSearch === "boolean"
			? { defaultWebSearch: project.defaultWebSearch }
			: {}),
		owned,
		// Only the owner is shown the share list. Somebody a project was shared
		// with has no business reading who else it went to.
		shares: owned
			? project.shares.map((share) => ({
					kind: share.kind,
					principal: share.kind === "user" ? share.email : share.name,
				}))
			: [],
		conversationCount,
		othersCount: Math.max(0, totalCount - conversationCount),
		updatedAt: project.updatedAt.toISOString(),
	};
}

/**
 * The system-prompt addition for one turn, built from the **context levels**
 * of a project (ADR 0137), always in this order:
 *
 * 1. **standing instructions** — in full;
 * 2. **pinned project files** — in full, the files members pinned;
 * 3. **project notes** — in full, the members' shared notes;
 * 4. **project files** — searched: passages from the project's own space
 *    (the unpinned files and the pinned alike), read as its owner;
 * 5. **linked knowledge bases** — searched: passages from the bases linked to
 *    the project, plus any attached to the conversation itself, read as the
 *    reader;
 * 6. **past chats** — not injected (ADR 0139): the assistant searches the
 *    project's earlier conversations on demand with `search_past_chats`
 *    (`searchPastChats` below), when the project indexes them.
 *
 * The first three are sent whole on every turn and are paid for on every turn
 * (which is why pinned files have a budget); levels 4 and 5 are retrieved for
 * the question being asked. The order is part of the contract: what the
 * project *is* first, what its members *wrote down* next, what was *found*
 * last. The project page lists the same levels, and `projectContext.spec`
 * asserts the order.
 *
 * Levels 2 and 3 are what members write into each other's prompts, so they
 * re-check that the person running the turn can still see the project
 * (`projectForMember`); level 1 trusts the conversation's `projectId`, as it
 * always has. A level that cannot be read logs and is skipped: a worse answer
 * beats none.
 *
 * The searched levels are **additive**: a conversation's own bases join the
 * project's candidate pool, they never replace it, so a base attached from
 * the composer cannot silently switch off the standing context the
 * conversation's project was built around. They also share one retrieval
 * budget, bounded best-first across every base, for the reason the `retrieve`
 * comment states — the cost of a prompt is the person's own. The passages are
 * then rendered as two blocks: files, linked knowledge.
 *
 * `project` may be absent: a conversation attached to no project retrieves
 * from its own bases alone, at the same default limit a project would start
 * with.
 *
 * `undefined` when there is nothing to add. Not an empty string: an empty
 * context block tells a model there was material and it was blank, which is
 * worse than saying nothing.
 */
export const DEFAULT_RETRIEVAL_LIMIT = 6;

export async function projectContext(
	options: Parameters<typeof projectContextParts>[0]
): Promise<string | undefined> {
	const { standing, retrieved } = await projectContextParts(options);
	const all = [standing, retrieved].filter((part): part is string => Boolean(part));
	return all.length > 0 ? all.join("\n\n") : undefined;
}

/**
 * The same context in two parts. `standing` (levels 1-3) is the same text on every turn of a
 * conversation until someone edits the project, so it belongs in the system prompt, where a provider's
 * prompt cache can keep it. `retrieved` (levels 4-6) is searched for the question being asked and
 * differs every turn: it goes on the latest user message instead (see `textGeneration/index.ts`), so it
 * cannot invalidate the cached prefix (the tools, the system prompt and the history) each time.
 */
export async function projectContextParts(options: {
	/** The conversation's project, when it belongs to one. */
	project?: Project;
	/** Bases attached to the conversation itself, additive to the project's. */
	knowledgeBaseIds?: string[];
	question: string;
	token: string | undefined;
	/** The generation's locals: who is asking, for the store's reach checks. */
	locals: App.Locals | undefined;
	/** The conversation being answered. Transcripts are never retrieved per turn (ADR 0139), so it is not needed here; callers may still pass it. */
	conversationId?: ObjectId | string;
}): Promise<{ standing?: string; retrieved?: string }> {
	const { project, question, token, locals } = options;
	const parts: string[] = [];
	const retrievedParts: string[] = [];

	// 1. Standing instructions.
	if (project?.instructions.trim()) parts.push(project.instructions.trim());

	if (project) {
		// 2. Pinned project files.
		try {
			const { buildPinnedFilesBlock, kickDeferredIndexing } =
				await import("#lib/server/projectFiles.ts");
			const member = await projectForMember(project._id, locals);
			const block = member ? await buildPinnedFilesBlock(member._id) : undefined;
			if (block) parts.push(block);
			// Files migrated from context documents wait for a member who is here to
			// pay for their embeddings; this turn's reader is one. Not awaited.
			if (member && token) {
				void kickDeferredIndexing(member, token).catch((err) =>
					logger.warn({ err: String(err) }, "project_deferred_indexing_failed")
				);
			}
		} catch (err) {
			logger.warn({ err: String(err) }, "project_documents_degraded: answering without them");
		}

		// 3. Project memory (its own deployment flag, and its own try/catch).
		try {
			const member = await projectForMemory(project._id, locals);
			if (member) {
				const { projectMemoryContext } = await import("#lib/server/memory/service.ts");
				const block = await projectMemoryContext(member._id);
				if (block) parts.push(block);
			}
		} catch (err) {
			logger.warn({ err: String(err) }, "[memory] project memory failed; continuing without it");
		}
	}

	const conversationBases = options.knowledgeBaseIds ?? [];
	const {
		bases: uniqueBases,
		spaceId,
		searchSpace,
	} = await knowledgeScope(project, conversationBases);

	// The caller is the reader: reach checks run against this person, and the
	// query's embedding is metered to their token. No signed-in user means
	// nothing to check against and nothing to bill — no retrieval.
	// A bare "ok" or "go ahead" asks nothing: no search (`isAcknowledgement`).
	if (
		token &&
		uniqueBases.length > 0 &&
		question.trim() &&
		!isAcknowledgement(question) &&
		knowledgeEnabled() &&
		locals?.user
	) {
		const caller = await callerFrom(locals);
		const passages = await retrieve({
			bases: uniqueBases,
			question,
			limit: project?.retrievalLimit ?? DEFAULT_RETRIEVAL_LIMIT,
			token,
			projectName: project?.name,
			caller,
			memory:
				project && spaceId && searchSpace
					? {
							baseId: spaceId,
							caller: await memoryCaller(spaceId, project),
						}
					: undefined,
		});
		const render = (hits: GatewaySearchHit[]) =>
			hits.map((hit) => `## ${hit.title || "untitled"}\n${hit.text}`).join("\n\n");
		const inSpace = (hit: RetrievedPassage) => hit.baseId === spaceId;
		// The search already leaves transcripts out; this keeps one that slips through out of the prompt.
		const isChat = (hit: RetrievedPassage) =>
			hit.source_ref?.startsWith(CONVERSATION_SOURCE_PREFIX) === true;

		// 4. Searched: the project's files, then the linked knowledge bases.
		const fromFiles = passages.filter((hit) => inSpace(hit) && !isChat(hit));
		if (fromFiles.length > 0) {
			retrievedParts.push(
				`The following passages come from this project's files. ${PASSAGE_USE}\n\n${fenceRetrievedPassages("this project's files", render(fromFiles))}`
			);
		}
		const fromKnowledge = passages.filter((hit) => !inSpace(hit) && !isChat(hit));
		if (fromKnowledge.length > 0) {
			// The conversation's own bases say "this conversation's knowledge":
			// with no project there is no project to name, and with both, the
			// project's bases belong to this conversation anyway.
			const source =
				conversationBases.length > 0 ? "this conversation's knowledge" : "this project's knowledge";
			retrievedParts.push(
				`The following passages come from ${source}. ${PASSAGE_USE}\n\n${fenceRetrievedPassages(source, render(fromKnowledge))}`
			);
		}
	}

	return {
		...(parts.length > 0 ? { standing: parts.join("\n\n") } : {}),
		...(retrievedParts.length > 0 ? { retrieved: retrievedParts.join("\n\n") } : {}),
	};
}

/**
 * The stores a chat's knowledge comes from: the project's linked bases and the conversation's own
 * (never a project's own space among them: existing data may carry one, and searching it there would
 * read a project's files twice, or another project's outright), plus the project's space while it
 * holds a file (past chats are a tool, ADR 0139, not part of this). Deduped, since a base attached to
 * both would crowd the budget with copies.
 */
async function knowledgeScope(
	project: Project | undefined,
	conversationBases: string[]
): Promise<{ bases: string[]; spaceId: string | undefined; searchSpace: boolean }> {
	const bases = await withoutMemoryBases([
		...(project?.knowledgeBaseIds ?? []),
		...conversationBases,
	]);
	const spaceId = project?.memoryBaseId;
	const searchSpace = Boolean(
		spaceId &&
		ObjectId.isValid(spaceId) &&
		(await collections.knowledgeDocuments.countDocuments(
			{ storeId: new ObjectId(spaceId), projectFile: { $exists: true } },
			{ limit: 1 }
		)) > 0
	);
	if (spaceId && searchSpace) bases.push(spaceId);
	return { bases: [...new Set(bases)], spaceId, searchSpace };
}

/** What `search_knowledge` may search this turn: the same stores as the automatic retrieval. */
export interface KnowledgeScope {
	project?: Project;
	bases: string[];
	spaceId?: string;
}

/**
 * The scope for `search_knowledge`, or `undefined` when the chat has nothing to search, knowledge is
 * off, or nobody is signed in. A project counts only for a current member (`projectForMember`): the
 * tool is called on purpose, so it re-checks what the automatic retrieval trusts.
 */
export async function knowledgeScopeFor(
	projectId: ObjectId | undefined,
	conversationBases: string[] | undefined,
	locals: App.Locals | undefined
): Promise<KnowledgeScope | undefined> {
	if (!locals?.user || !knowledgeEnabled()) return undefined;
	const project = projectId ? await projectForMember(projectId, locals) : undefined;
	const scope = await knowledgeScope(project, conversationBases ?? []);
	if (scope.bases.length === 0) return undefined;
	return {
		...(project ? { project } : {}),
		bases: scope.bases,
		...(scope.searchSpace && scope.spaceId ? { spaceId: scope.spaceId } : {}),
	};
}

/** One passage `search_knowledge` returns, with where it came from. */
export interface KnowledgeHit {
	document: string;
	base: string;
	text: string;
}

/**
 * Search the chat's own knowledge (the project's files and the attached bases) with the model's
 * words: the same reader and access rules as the automatic retrieval (`retrieve`: the project space
 * as its owner where it is the owner's own, every other base as the reader, a base the reader cannot
 * reach is skipped), the same transcript exclusion. `only` limits it to one base by name or id.
 */
export async function searchKnowledge(options: {
	scope: KnowledgeScope;
	caller: Caller;
	token: string;
	query: string;
	limit: number;
	only?: string;
}): Promise<KnowledgeHit[]> {
	const { scope, caller, token, query, limit, only } = options;
	const stores = await collections.vectorStores
		.find({
			_id: { $in: scope.bases.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id)) },
		})
		.project<{ _id: ObjectId; name?: string }>({ name: 1 })
		.toArray();
	const names = new Map(
		stores.map((store) => [store._id.toString(), store.name ?? "Knowledge base"])
	);
	const label = (id: string) =>
		id === scope.spaceId ? "Project files" : (names.get(id) ?? "Knowledge base");
	let bases = scope.bases;
	if (only?.trim()) {
		const wanted = only.trim().toLowerCase();
		bases = bases.filter((id) => id === wanted || label(id).toLowerCase() === wanted);
		if (bases.length === 0) {
			bases = scope.bases.filter((id) => label(id).toLowerCase().includes(wanted));
		}
	}
	if (bases.length === 0) return [];
	const passages = await retrieve({
		bases,
		question: query,
		limit,
		token,
		projectName: scope.project?.name,
		caller,
		memory:
			scope.project && scope.spaceId && bases.includes(scope.spaceId)
				? { baseId: scope.spaceId, caller: await memoryCaller(scope.spaceId, scope.project) }
				: undefined,
	});
	return passages
		.filter((hit) => !hit.source_ref?.startsWith(CONVERSATION_SOURCE_PREFIX))
		.map((hit) => ({
			document: hit.title || "untitled",
			base: label(hit.baseId),
			text: hit.text,
		}));
}

/** What the model is told to do with retrieved passages; one sentence for both kinds. */
const PASSAGE_USE =
	"Use them where they help and say which one you used. If none helps, answer without mentioning them.";

/** A passage, and the base it came from — the split between levels 4 and 5. */
type RetrievedPassage = GatewaySearchHit & { baseId: string };

async function retrieve(options: {
	bases: string[];
	question: string;
	limit: number;
	token: string;
	projectName: string | undefined;
	caller: Caller;
	/**
	 * The project's own space, read as its owner (see the header). The past-chat
	 * transcripts in it are always left out (ADR 0139: the tool searches them).
	 */
	memory?: { baseId: string; caller: Caller | undefined };
}): Promise<RetrievedPassage[]> {
	const { bases, question, limit, token, projectName, caller, memory } = options;
	const hits: RetrievedPassage[] = [];
	// The chat's own store, since ADR 0070: an in-process search.
	for (const baseId of bases) {
		try {
			const isSpace = memory !== undefined && baseId === memory.baseId;
			const answer = await searchBase(
				baseId,
				isSpace && memory.caller ? memory.caller : caller,
				token,
				{ query: question, max_num_results: limit },
				isSpace ? { excludeSourceRefPrefix: CONVERSATION_SOURCE_PREFIX } : undefined
			);
			hits.push(...answer.data.map((hit) => ({ ...hit, baseId })));
		} catch (err) {
			logger.warn(
				{ err, project: projectName, base: baseId },
				"project_retrieval_degraded: answering without this base"
			);
		}
	}
	// Best first, then bounded across every base rather than per base: four
	// bases at a limit of six would otherwise put twenty-four passages in front
	// of the model, and the cost of a prompt is the person's own.
	hits.sort((a, b) => b.score - a.score);
	return hits.slice(0, limit);
}

/** A caller that is `ownerId` and nothing more: the memory base's own owner. */
export const asOwner = (ownerId: OwnerKey): Promise<Caller> => ownerCaller(ownerId);

/**
 * The identity a project's memory base is read and written as: the project's
 * owner, and only for a base that owner owns. A base made before the base
 * belonged to the project is owned by whichever member spoke first; acting as
 * *them* on everyone's behalf would keep writing the whole project's
 * transcripts into one member's personal base, where they outlive that
 * member's place in the project. Such a legacy base yields `undefined`: the
 * writer replaces it, and a reader meets it only as themselves.
 */
export async function memoryCaller(baseId: string, project: Project): Promise<Caller | undefined> {
	if (!ObjectId.isValid(baseId)) return undefined;
	const base = await collections.vectorStores.findOne(
		{ _id: new ObjectId(baseId) },
		{ projection: { ownerId: 1 } }
	);
	const owner = await ownerKeysFor(project.userId);
	return hasOwnerKey(owner, base?.ownerId) ? asOwner(project.userId) : undefined;
}

/**
 * The conversation's project, if the assistant may search its past chats this turn (ADR 0139):
 * the conversation belongs to a project that indexes its chats, knowledge is on, and the person
 * running the turn is still the owner or someone it is shared with (`projectForFiles` re-checks
 * both, each turn).
 */
export async function projectForPastChats(
	projectId: ObjectId | undefined,
	locals: App.Locals | undefined
): Promise<Project | undefined> {
	const project = await projectForFiles(projectId, locals);
	return project?.indexPastChats ? project : undefined;
}

/** What `search_past_chats` returns for one hit. */
export interface PastChatHit {
	conversationId: string;
	title: string;
	/** The conversation's last update (an ISO string), else when its transcript was indexed. */
	date: string | undefined;
	/** Whether the reader started this chat: only then is its link one they can open. */
	own: boolean;
	text: string;
}

/**
 * Search the project's past chats (ADR 0139): the transcript passages in its space, never the
 * conversation `excludeConversationId` (the chat being asked from).
 *
 * ## Whose chats, and as whom
 *
 * The space holds the transcripts of every member's chats in the project, and it is read the way
 * the per-turn search read it before this tool: as the project's owner where the space is the
 * owner's own (`memoryCaller`), otherwise as the reader (a legacy base the reader can reach only as
 * themselves). So a member finds the project's other members' chats exactly as they did when the
 * passages were injected; a project is a shared workspace and its past chats are part of what is
 * shared. This does not widen anything. A conversation that is gone (deleted, so its row is
 * missing) is dropped; so is one whose project is another (a stale index row).
 */
export async function searchPastChats(options: {
	project: Project;
	/** The reader: used where the space is not the owner's own. */
	caller: Caller;
	token: string;
	query: string;
	limit: number;
	excludeConversationId?: ObjectId;
}): Promise<PastChatHit[]> {
	const { project, caller, token, query, limit, excludeConversationId } = options;
	const spaceId = project.memoryBaseId;
	if (!spaceId || !ObjectId.isValid(spaceId)) return [];
	const reader = (await memoryCaller(spaceId, project)) ?? caller;
	// Over-asked: the files in the space share the candidates, and the filter runs before the cut.
	const answer = await searchBase(
		spaceId,
		reader,
		token,
		{ query, max_num_results: Math.min(limit * 3, 24) },
		{
			onlySourceRefPrefix: CONVERSATION_SOURCE_PREFIX,
			...(excludeConversationId
				? { excludeSourceRefPrefix: [conversationSourceRef(excludeConversationId)] }
				: {}),
		}
	);
	const ids = new Map<string, ObjectId>();
	for (const hit of answer.data) {
		const raw = hit.source_ref?.slice(CONVERSATION_SOURCE_PREFIX.length);
		if (raw && ObjectId.isValid(raw)) ids.set(raw, new ObjectId(raw));
	}
	const rows = await collections.conversations
		.find({ _id: { $in: [...ids.values()] }, projectId: project._id })
		.project<Pick<Conversation, "_id" | "userId"> & { title?: string; updatedAt?: Date }>({
			title: 1,
			updatedAt: 1,
			userId: 1,
		})
		.toArray();
	const byId = new Map(rows.map((row) => [row._id.toString(), row]));
	const callerKeys = caller.userId ? await ownerKeysFor(caller.userId) : [];
	const hits: PastChatHit[] = [];
	for (const hit of answer.data) {
		const id = hit.source_ref?.slice(CONVERSATION_SOURCE_PREFIX.length) ?? "";
		const row = byId.get(id);
		if (!row) continue;
		hits.push({
			conversationId: id,
			title: row.title || hit.title || "Untitled conversation",
			date: row.updatedAt?.toISOString(),
			own: hasOwnerKey(callerKeys, row.userId),
			text: hit.text,
		});
		if (hits.length >= limit) break;
	}
	return hits;
}

/**
 * Make the project's past-chats base, owned by the project's owner, and claim
 * it on the project; the id of the base the project ends up with. The claim is
 * conditional, so two callers (a first turn, the owner choosing an embedding
 * model) end up with one base: the loser's is dropped. `embeddingModel` is the
 * owner's choice (`""` or absent: the deployment's default), checked against
 * what `token`'s holder may use.
 */
export async function createMemoryBase(
	project: Project,
	choice?: { embeddingModel?: string | null; token?: string }
): Promise<string | undefined> {
	const { createStore } = await import("#lib/server/knowledge/service.ts");
	// An owner no user answers to would leave the base owned by the random id `ownerCaller` makes up.
	if (!(await userIdOfOwner(project.userId))) return undefined;
	const created = await createStore(
		await asOwner(project.userId),
		{
			name: `${project.name} — project files`,
			description: SPACE_DESCRIPTION,
			embedding_model: choice?.embeddingModel,
		},
		choice?.token
	);
	const claimed = await collections.projects.updateOne(
		{
			_id: project._id,
			memoryBaseId: project.memoryBaseId ?? { $exists: false },
		},
		// The create-time embedder choice has done its job: a later rebuild
		// follows the index's own model or the default.
		{
			$set: { memoryBaseId: created.id, updatedAt: new Date() },
			$unset: { pastChatsEmbeddingModel: "" },
		}
	);
	if (claimed.modifiedCount === 1) return created.id;
	const { deleteDerived } = await import("#lib/server/knowledge/deleteDerived.ts");
	await deleteDerived({ storeIds: new ObjectId(created.id), dropStores: true });
	const current = await collections.projects.findOne({ _id: project._id });
	return current?.memoryBaseId;
}

/**
 * What the project space's base says about itself on the Knowledge screen. It
 * used to read "Safe to empty; it refills as you talk" (the past-chats base);
 * `ensureProjectSpace` rewrites an old description so nobody empties files.
 */
const SPACE_DESCRIPTION =
	"This project's own searchable space: the files members add and, when it is " +
	"on, transcripts of its chats. Managed from the project page; it goes with the project.";
const OLD_SPACE_DESCRIPTION_MARK = "Safe to empty";

/**
 * The project's own searchable space (ADR 0137: "Project files"): the base
 * that already holds past chats (`Project.memoryBaseId`), made on first use
 * when there is none, and the identity it is written as, the project's owner.
 * One function for every writer (a file added, a chat indexed, the migration),
 * so they cannot disagree about which base it is.
 *
 * A base made before the base belonged to the project is owned by whichever
 * member spoke first and yields no writer (`memoryCaller`): a fresh one is
 * made, owned by the project's owner, and claimed. `turn` is the speaker, for
 * the stored embedder choice; absent (a migration) the deployment default
 * applies.
 */
export async function ensureProjectSpace(
	project: Project,
	turn?: { token: string; userId: ObjectId }
): Promise<{ baseId: string; writer: Caller }> {
	let baseId = project.memoryBaseId;
	let writer = baseId ? await memoryCaller(baseId, project) : undefined;
	if (!writer) {
		baseId = await createMemoryBase(project, turn ? await storedEmbedder(project, turn) : {});
		writer = baseId ? await memoryCaller(baseId, project) : undefined;
	}
	if (!baseId || !writer) throw new Error("The project has no space to write to.");
	const base = await collections.vectorStores.findOne(
		{ _id: new ObjectId(baseId) },
		{ projection: { description: 1, embeddingModel: 1, embeddingChosen: 1, dimensions: 1 } }
	);
	if (base?.description?.includes(OLD_SPACE_DESCRIPTION_MARK)) {
		await collections.vectorStores.updateOne(
			{ _id: base._id },
			{ $set: { description: SPACE_DESCRIPTION, name: `${project.name} — project files` } }
		);
	}
	// A space made before an administrator named an embedding model has none and
	// nothing indexed: it follows the deployment's default from the first file.
	if (base && !base.embeddingModel && base.dimensions === null) {
		const { readConfig } = await import("#lib/server/knowledge/service.ts");
		const config = await readConfig();
		if (config.embeddingModel) {
			await collections.vectorStores.updateOne(
				{ _id: base._id, embeddingModel: "" },
				{
					$set: {
						embeddingModel: config.embeddingModel,
						passagePrefix: config.passagePrefix ?? "",
						queryPrefix: config.queryPrefix ?? "",
					},
				}
			);
		}
	}
	return { baseId, writer };
}

/**
 * The embedder the project's first past-chats base is made with: the choice
 * stored at creation, checked with the owner's access: the turn's token when
 * the owner is speaking, else their schedule grant's when they have one, else
 * the speaking member's own. A model that access cannot use falls back to the
 * deployment default (the choice is cleared once the base is made), so a base
 * is always made and the member's own turns can embed into it.
 */
async function storedEmbedder(
	project: Project,
	turn: { token: string; userId: ObjectId }
): Promise<{ embeddingModel?: string; token?: string }> {
	const stored = project.pastChatsEmbeddingModel;
	if (!stored) return {};
	let checkToken = turn.token;
	let asOwnerAccess = hasOwnerKey(await ownerKeysFor(turn.userId), project.userId);
	if (!asOwnerAccess) {
		try {
			const grants = await import("#lib/server/schedules/grants.ts");
			// Grants are kept by the Cerea user id.
			const ownerId = await userIdOfOwner(project.userId);
			if (ownerId && (await grants.hasGrant(ownerId))) {
				checkToken = (await grants.accessTokenFor(ownerId, { forSchedule: true })).value;
				asOwnerAccess = true;
			}
		} catch (err) {
			logger.warn({ err, project: project._id.toString() }, "project_owner_token_unavailable");
		}
	}
	const { embeddingModelsFor } = await import("#lib/server/knowledge/service.ts");
	const allowed = await embeddingModelsFor(checkToken);
	if (allowed?.includes(stored)) return { embeddingModel: stored, token: checkToken };
	logger.warn(
		{ project: project._id.toString(), model: stored, checkedAsOwner: asOwnerAccess },
		"project_past_chats_embedder_unavailable: the chosen model cannot be used here; using the default"
	);
	return {};
}

/** Writes of a transcript before a conversation that keeps changing is left to its next turn. */
const INDEX_ATTEMPTS = 3;

/**
 * A conversation as its project's memory keeps it: "gone" when it no longer exists, "moved" when
 * it is no longer in this project. An answer still being written is left out: the end of its own
 * turn indexes it.
 */
async function readTranscript(conversationId: Conversation["_id"], projectId: Project["_id"]) {
	// Before the messages: a run that ends in between then leaves its answer out, not half of it in.
	const runs = await collections.generations
		.find({ conversationId, status: "running" }, { projection: { messageId: 1 } })
		.toArray();
	const row = await collections.conversations.findOne(
		{ _id: conversationId },
		{
			projection: {
				projectId: 1,
				title: 1,
				"messages.id": 1,
				"messages.from": 1,
				"messages.content": 1,
			},
		}
	);
	if (!row) return "gone";
	if (!row.projectId?.equals(projectId)) return "moved";
	const running = new Set(runs.map((run) => run.messageId));
	const lines = row.messages
		.filter(
			(message) =>
				(message.from === "user" || message.from === "assistant") &&
				!running.has(message.id) &&
				message.content.trim()
		)
		.map((message) => ({
			id: message.id,
			text: `${message.from === "user" ? "Asked" : "Answered"}: ${message.content}`,
		}))
		.filter((line) => line.text.length > 8);
	return {
		title: row.title,
		/** Every message still there, and those whose text is in the transcript. */
		ids: new Set(row.messages.map((message) => message.id)),
		spoken: lines.map((line) => line.id),
		// The whole thread, not the last turn: a transcript is only useful as
		// a unit, and `source_ref` makes rewriting it cheap and idempotent.
		transcript: lines.map((line) => line.text).join("\n\n"),
	};
}

/**
 * Drop one conversation's transcript from one project's space. Not by conversation alone: a chat
 * moved to another project has its transcript there, which stays.
 */
async function forgetTranscript(baseId: string, sourceRef: string): Promise<void> {
	if (!ObjectId.isValid(baseId)) return;
	const docs = await collections.knowledgeDocuments
		.find({ storeId: new ObjectId(baseId), sourceRef }, { projection: { _id: 1 } })
		.toArray();
	if (docs.length === 0) return;
	const { deleteDerived } = await import("#lib/server/knowledge/deleteDerived.ts");
	await deleteDerived({ documentIds: docs.map((doc) => doc._id) });
}

/**
 * Write a conversation's exchange into its project's memory base.
 *
 * Called after a turn finishes, and it is deliberately not awaited by the
 * generation: a failure here must not cost somebody their answer. The whole
 * function is therefore its own try/catch; its outward sign is a log line and,
 * where the base exists, a `failed` document row in it — the same status and
 * the same place a failed file shows up.
 *
 * The base is created on demand and named after the project, because a base
 * called "Chat memory" in a list of a person's knowledge bases is a mystery.
 * It is an ordinary knowledge base, visible on the Knowledge screen, and that
 * is on purpose: the transcripts are in a store somebody can inspect, empty
 * and delete like any other.
 */
export async function indexConversation(options: {
	project: Project;
	conversation: Conversation;
	token: string | undefined;
	/** The turn's locals: whose memory base this is, for ownership and reach. */
	locals: App.Locals | undefined;
}): Promise<void> {
	const { project, conversation, token, locals } = options;
	// No pipeline, no memory: with the deployment switch off there is no store
	// to write to, and answering the turn never depended on this anyway.
	if (!project.indexPastChats || !token || !knowledgeEnabled()) return;

	if (!locals?.user) return;
	const sourceRef = conversationSourceRef(conversation._id);
	let title = conversation.title || "Untitled conversation";
	// Known once the base exists, so a failure can be put where the person
	// looks: the base's own document list.
	let failedInto: ObjectId | undefined;
	try {
		// Moved or deleted before the write began: no space is made for it.
		if (typeof (await readTranscript(conversation._id, project._id)) === "string") {
			if (project.memoryBaseId) await forgetTranscript(project.memoryBaseId, sourceRef);
			return;
		}

		// The chat's own store, since ADR 0070: the memory base is created
		// here, owned by the *project's* owner whoever is talking, and written
		// in-process as its owner (see the header).
		const { addText } = await import("#lib/server/knowledge/service.ts");
		const space = await ensureProjectSpace(project, { token, userId: locals.user._id });
		const baseId = space.baseId;
		const writer = space.writer;
		failedInto = new ObjectId(baseId);

		// A model the project's owner chose may be one this member is not granted.
		// Their embedding call would be refused and the whole index would read as
		// failed because of one member's turn: skip this turn instead, and say
		// so in the log. The owner's own turns keep the index current.
		const store = await collections.vectorStores.findOne(
			{ _id: failedInto },
			{ projection: { embeddingModel: 1, embeddingChosen: 1 } }
		);
		if (store?.embeddingChosen && store.embeddingModel) {
			const { embeddingModelsFor } = await import("#lib/server/knowledge/service.ts");
			const mine = await embeddingModelsFor(token);
			if (mine && !mine.includes(store.embeddingModel)) {
				logger.info(
					{ project: project.name, model: store.embeddingModel },
					"project_memory_index_skipped: this member cannot use the index's embedding model"
				);
				return;
			}
		}

		const forget = () => forgetTranscript(baseId, sourceRef);
		// From the database, not from the turn's memory: a message deleted during the turn must
		// stay out, and another branch's answer belongs in.
		let read = await readTranscript(conversation._id, project._id);
		for (let attempt = 1; typeof read !== "string"; attempt++) {
			title = read.title || "Untitled conversation";
			const { transcript } = read;
			if (transcript.trim().length < 40) {
				// Nothing worth retrieving — and nothing worth keeping either: a
				// transcript shortened under the minimum (an edit, a message
				// delete) must not leave its longer predecessor retrievable.
				await forget();
				return;
			}

			let failure: { err: unknown } | undefined;
			try {
				await addText(baseId, writer, token, { text: transcript, title, source_ref: sourceRef });
			} catch (err) {
				failure = { err };
			}

			// The conversation may have changed, moved or gone while this was written: the route
			// deletes first and removes the transcript after, so the write above can bring back
			// what was just removed. It can also land after a newer one.
			const after = await readTranscript(conversation._id, project._id);
			if (typeof after === "string") break;
			const lost = read.spoken.some((id) => !after.ids.has(id));
			// Deleted text goes at once, and what is left is written whatever the attempts: each
			// such round needs another deletion, so this ends.
			if (lost) await forget();
			else {
				// Deleting an answer that was still being written removes the document too, although
				// its text was never in it: write it again.
				const removed =
					(await collections.knowledgeDocuments.countDocuments(
						{ storeId: new ObjectId(baseId), sourceRef },
						{ limit: 1 }
					)) === 0;
				if ((after.transcript === transcript && !removed) || attempt >= INDEX_ATTEMPTS) {
					if (failure) throw failure.err;
					return;
				}
			}
			read = after;
		}
		await forget();
	} catch (err) {
		logger.warn(
			{ err, project: project.name, conversation: conversation._id.toString() },
			"project_memory_index_failed: this exchange will not be retrievable"
		);
		// An ingest failure is already on the document's row; this is for the
		// rest (the write itself refused, the store unreachable).
		// Not for a conversation deleted or moved mid-index: that would recreate a row
		// carrying its title.
		const stillThere = await collections.conversations.countDocuments(
			{ _id: conversation._id, projectId: project._id },
			{ limit: 1 }
		);
		if (failedInto && stillThere > 0) {
			const { markIndexFailed, KnowledgeError } = await import("#lib/server/knowledge/service.ts");
			await markIndexFailed(
				failedInto,
				sourceRef,
				title,
				err instanceof KnowledgeError ? err.message : INDEX_SENTENCES.conversation
			);
		}
	}
}

/**
 * Validate a client-supplied list of knowledge bases to attach to one
 * conversation, and hand back the ids — or `undefined` when the field was
 * absent, so an endpoint can tell "not sent" from "sent empty".
 *
 * The schema is the project create schema's (`knowledgeBaseId`, at most
 * twenty), and the access rule is stricter than a project create's in one
 * deliberate way: every id must name a base the *sender* can already read.
 * A project stores well-formed ids and leaves the checking to retrieval,
 * which is right for a one-time configuration — but an attach is a live
 * action on a list the picker has just shown, so storing an id that names
 * nothing would make every later turn retrieve from a base that is not
 * there, discoverable only through the degraded-retrieval log. Refusing
 * here turns that silent degradation into an error the person can act on.
 * Retrieval still re-checks the reader on every turn, so a share revoked
 * after attaching degrades exactly as a project's would.
 *
 * Attaching needs a signed-in account, like starting a conversation in a
 * project does: retrieval runs as the reader, and an anonymous session has
 * no reader to be.
 */
export async function parseAttachedKnowledgeBaseIds(
	value: unknown,
	locals: App.Locals
): Promise<string[] | undefined> {
	const parsed = z.array(knowledgeBaseId).max(20).optional().safeParse(value);
	if (!parsed.success) {
		error(400, parsed.error.issues[0]?.message ?? "Those knowledge bases are not valid.");
	}
	if (!parsed.data) return undefined;
	if (!parsed.data.length) return parsed.data;
	await rejectMemoryBases(parsed.data);
	// The UI hides attaching when the pipeline is off, so a non-empty list
	// here names bases a deployment without a store cannot check — refuse
	// rather than storing ids every later turn would silently skip. 404, not
	// 400: the feature does not exist in this deployment.
	if (!knowledgeEnabled()) {
		error(404, "Knowledge bases are not turned on here.");
	}
	if (!locals.user) {
		error(401, "Knowledge bases need a signed-in account.");
	}
	const caller = await callerFrom(locals);
	try {
		await reachableStores(parsed.data, caller);
	} catch {
		error(400, "One of those knowledge bases is not available to you.");
	}
	return parsed.data;
}

/**
 * Linking user-owned knowledge bases to a project checks that the person
 * linking, the project's owner, can read each of them (ADR 0137), as the
 * composer's attach does: an id that names nothing, or somebody else's
 * unshared base, is a 400 now rather than a silent gap at every later turn.
 * Retrieval still re-checks the *reader* on every turn, so a share revoked
 * after linking degrades exactly as before.
 *
 * `already` are the ids the project holds, which are not re-checked: saving
 * an unrelated change must not fail because an old link lost its share.
 */
export async function assertOwnerCanReadLinks(
	ids: string[],
	locals: App.Locals,
	already: string[] = []
): Promise<void> {
	const fresh = ids.filter((id) => !already.includes(id));
	if (fresh.length === 0) return;
	if (!knowledgeEnabled()) error(404, "Knowledge bases are not turned on here.");
	if (!locals.user) error(401, "Knowledge bases need a signed-in account.");
	try {
		await reachableStores(fresh, await callerFrom(locals));
	} catch {
		error(400, "One of those knowledge bases is not available to you.");
	}
}

/**
 * A conversation's attached bases as `{id, name}` pairs, in stored order,
 * for the composer's removable chips.
 *
 * Names resolve against the store as it exists now: a base deleted since it
 * was attached is simply left out of what the composer shows, while its id
 * stays on the conversation until the next attach or detach rewrites the
 * list — retrieval already skips it, logged.
 */
export async function knowledgeBaseViews(
	ids: string[] | undefined
): Promise<{ id: string; name: string }[]> {
	if (!ids || ids.length === 0) return [];
	ids = await withoutMemoryBases(ids);
	const objectIds = ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
	if (objectIds.length === 0) return [];
	const rows = await collections.vectorStores
		.find({ _id: { $in: objectIds } }, { projection: { name: 1 } })
		.toArray();
	const names = new Map(rows.map((row) => [row._id.toString(), row.name]));
	return ids.filter((id) => names.has(id)).map((id) => ({ id, name: names.get(id) as string }));
}
