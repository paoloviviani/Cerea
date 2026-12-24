/**
 * The knowledge pipeline's operations, chat-side (ADR 0070).
 *
 * Every function here returns objects in the shapes the browser's screens
 * already read (`VectorStore`, `KnowledgeDocument`, `KnowledgeStatus`), so the
 * screens did not move when the store did. The Mongo documents carry the
 * things a person names; the Postgres chunks carry only what a ranking query
 * reads.
 */
import {
	hasOwnerKey,
	keysOfUser,
	ownerIdentity,
	ownerKeysFor,
	userIdOfOwner,
	usersByOwnerKey,
	writeOwnerKey,
} from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { readerModelsFor } from "./readers";
import { sharingEmailFor } from "#lib/server/identity/sharingEmail.ts";
import { createHash, randomUUID } from "node:crypto";
import { ObjectId } from "bson";

import { collections } from "#lib/server/database.ts";
import { gateway, GatewayCallFailed } from "#lib/server/gatewayServer.ts";
import { logger } from "#lib/server/logger.ts";
import { chunkMarkdown } from "./chunking";
import { INDEXED_DIMENSIONS, toUuid, withClient } from "./db";
import { isMrlModel, tooWideMessage, truncateRenormalise } from "./mrl";
import { fromUuid } from "./db";
import { deleteDerived } from "./deleteDerived";
import { embed } from "./embed";
import { candidateCount, fuseRanked, hybridEnabled, lexicalQuery, type Match } from "./hybrid";
import { detectPreset, passagePrefixChanged, prefixFor } from "#lib/embeddingPrefix.ts";
import { memoryBaseOwner, memoryBaseOwners, type MemoryBaseOwner } from "./memoryBases";
import {
	resolveExtractor,
	type ExtractorCandidate,
	type ExtractorSource,
} from "./extractorResolution";
import type { KnowledgeConfig, KnowledgeDocument, VectorStore } from "#lib/types/VectorStore.ts";
import { indexErrorForUser } from "./indexError";
import { INDEX_SENTENCES, notTextSentence } from "./indexSentences";
import { appConfig } from "#lib/server/appConfig.ts";

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export class KnowledgeError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message);
		this.name = "KnowledgeError";
	}
}

/** Nothing to prepare documents with: the server's setup, not the request, is what is missing. */
export class SearchModelMissingError extends KnowledgeError {
	constructor(message: string) {
		super(400, message);
	}
}

const DEFAULT_CONFIG: Omit<KnowledgeConfig, "_id" | "createdAt" | "updatedAt"> = {
	enabled: false,
	embeddingModel: null,
	passagePrefix: "",
	queryPrefix: "",
	chunkChars: 1200,
	chunkOverlap: 150,
};

// -- configuration -----------------------------------------------------------

export async function readConfig(): Promise<KnowledgeConfig> {
	const row = await collections.knowledgeConfig.findOne({});
	return {
		...DEFAULT_CONFIG,
		...(row ?? {}),
		_id: (row?._id as ObjectId) ?? new ObjectId(),
		createdAt: row?.createdAt ?? new Date(),
		updatedAt: row?.updatedAt ?? new Date(),
	};
}

export async function writeConfig(
	patch: Partial<KnowledgeConfig>,
	meta: { changedBy?: string | null; reason?: string } = {}
): Promise<KnowledgeConfig> {
	const current = await readConfig();
	const next: KnowledgeConfig = {
		...current,
		...patch,
		updatedAt: new Date(),
	};
	// Overlap never exceeds a third of the passage: past that, the same words
	// sit in enough neighbouring passages that a search returns one passage
	// three times over. Capped here rather than only at base creation, so the
	// geometry the screen shows is the geometry a new base will copy.
	next.chunkOverlap = Math.min(next.chunkOverlap, Math.floor(next.chunkChars / 3));

	const id = new ObjectId(current._id as ObjectId);
	const saved = { ...next, _id: id };
	await collections.knowledgeConfig.replaceOne({ _id: id } as never, saved as never, {
		upsert: true,
	});

	const changed =
		saved.enabled !== current.enabled ||
		saved.embeddingModel !== current.embeddingModel ||
		(saved.passagePrefix ?? "") !== (current.passagePrefix ?? "") ||
		(saved.queryPrefix ?? "") !== (current.queryPrefix ?? "") ||
		saved.extractorModel !== current.extractorModel ||
		saved.chunkChars !== current.chunkChars ||
		saved.chunkOverlap !== current.chunkOverlap;
	if (changed) {
		// Append-only, and only when something actually moved: the screen shows
		// this as the audit trail of decisions, and a no-op save is not one.
		await collections.knowledgeConfigHistory.insertOne({
			embeddingModel: saved.embeddingModel ?? null,
			passagePrefix: saved.passagePrefix ?? "",
			queryPrefix: saved.queryPrefix ?? "",
			extractorModel: saved.extractorModel ?? null,
			chunkChars: saved.chunkChars,
			chunkOverlap: saved.chunkOverlap,
			reason: meta.reason ?? "",
			changedBy: meta.changedBy ?? null,
			createdAt: new Date(),
		});
	}
	return saved;
}

/** Is the pipeline usable: an embedding model named?
 *
 * Whether knowledge bases exist at all is the deployment's switch
 * (`CHAT_KNOWLEDGE_ENABLED`, which hides these routes when off). The stored
 * `enabled` field is a leftover nothing on the screen ever set, so reading it
 * here left every deployment "not ready" with a model chosen. */
function configReady(config: KnowledgeConfig): boolean {
	return Boolean(config.embeddingModel);
}

/**
 * The embedding models this caller may use: the gateway's catalogue for their
 * own token, kept to embeddings. `null` when the catalogue could not be read
 * (no token, gateway down), which callers treat as "cannot tell" rather than
 * "none".
 */
export async function embeddingModelsFor(token: string | undefined): Promise<string[] | null> {
	if (!token) return null;
	try {
		const models = await gateway.get<{ data: { id: string; kind?: string }[] }>(
			token,
			"models?include=embedding"
		);
		return models.data.filter((model) => model.kind === "embedding").map((model) => model.id);
	} catch (err) {
		logger.warn({ err }, "knowledge_embedding_models_probe_failed");
		return null;
	}
}

/**
 * A document reader a user asked to save, checked against what they may use.
 * `""`, null or absent means the deployment's default reader (returned as
 * null). A name outside their list is a 400, and so is a catalogue that cannot
 * be read: a name nobody could check would be refused or replaced at use.
 */
export async function validateReaderChoice(
	requested: unknown,
	token: string | undefined
): Promise<string | null> {
	return (await validateReader(requested, token))?.model ?? null;
}

/** As `validateReaderChoice`, also saying whether the reader is a local one. */
export async function validateReader(
	requested: unknown,
	token: string | undefined
): Promise<{ model: string; local: boolean } | null> {
	if (requested !== undefined && requested !== null && typeof requested !== "string") {
		throw new KnowledgeError(400, "reader_model must be a model name or empty.");
	}
	const name = (requested ?? "").trim();
	if (!name) return null;
	const allowed = await readerModelsFor(token);
	const found = allowed?.find((model) => model.id === name);
	if (!found) {
		throw new KnowledgeError(400, `“${name}” is not a document reader you can use.`);
	}
	return { model: found.id, local: found.local };
}

/**
 * A model a user asked for, checked against what they may use. `""` or absent
 * means the deployment's default. A name outside their list is a 400; when the
 * catalogue cannot be read the request is refused too, since a name nobody
 * could check would fail on first use.
 */
async function resolveChosenModel(
	requested: string | null | undefined,
	token: string | undefined,
	config: KnowledgeConfig
): Promise<{ model: string; chosen: boolean; passagePrefix: string; queryPrefix: string }> {
	const name = (requested ?? "").trim();
	if (!name || name === config.embeddingModel) {
		return {
			model: config.embeddingModel ?? "",
			chosen: false,
			passagePrefix: config.passagePrefix ?? "",
			queryPrefix: config.queryPrefix ?? "",
		};
	}
	const allowed = await embeddingModelsFor(token);
	if (!allowed?.includes(name)) {
		throw new KnowledgeError(400, `“${name}” is not a search model you can use.`);
	}
	// The deployment's prefixes belong to its default model, not to this one:
	// a chosen model takes its own card's, where it is one we know (e5, nomic).
	const preset = detectPreset(name);
	return {
		model: name,
		chosen: true,
		passagePrefix: preset?.passage ?? "",
		queryPrefix: preset?.query ?? "",
	};
}

/**
 * A past-chats embedding choice made on a form, checked as the past-chats POST
 * checks `embedding_model`: `""` or the deployment's default is "no choice"
 * (returned as `""`); any other name must be one the user may use, else a 400.
 */
export async function validateEmbeddingChoice(
	requested: string | null | undefined,
	token: string | undefined
): Promise<string> {
	const choice = await resolveChosenModel(requested, token, await readConfig());
	return choice.chosen ? choice.model : "";
}

// -- reach -------------------------------------------------------------------

export interface Caller {
	userId: ObjectId;
	email: string | null;
	/** The gateway's groups for this caller, from `/v1/me` (ADR 0069). */
	groups: string[];
	isAdmin: boolean;
	/** Every key this caller's rows may carry (ADR 0161); absent, `userId` alone. */
	ownerKeys?: OwnerKey[];
}

const keysOfCaller = (caller: Caller): OwnerKey[] => caller.ownerKeys ?? [caller.userId];

/** Whether a row's owner field names this caller, under any of their keys. */
export const ownedBy = (owner: OwnerKey, caller: Caller): boolean =>
	hasOwnerKey(keysOfCaller(caller), owner);

/** Whether a stored upload is this caller's: its `metadata.owner` is one of their keys as a string. */
const uploadedBy = (owner: unknown, caller: Caller): boolean =>
	keysOfCaller(caller).some((key) => key.toString() === owner);

/**
 * The caller that is this owner and nothing more, for work done in an owner's name. An owner whose
 * user is gone gets an id that matches nothing beside the keys.
 */
export async function ownerCaller(owner: OwnerKey): Promise<Caller> {
	return {
		userId: (await userIdOfOwner(owner)) ?? new ObjectId(),
		ownerKeys: await ownerKeysFor(owner),
		email: null,
		groups: [],
		isAdmin: false,
	};
}

/**
 * The caller, from the request's locals: the chat's own user for ownership,
 * the gateway's answer for the groups a share may name.
 */
export async function callerFrom(locals: App.Locals): Promise<Caller> {
	if (!locals.user) {
		throw new KnowledgeError(401, "Sign in to use knowledge bases.");
	}
	const { callerIdentity } = await import("#lib/server/admin.ts");
	const identity = await callerIdentity(locals);
	return {
		userId: locals.user._id,
		ownerKeys: keysOfUser(locals.user),
		email:
			(await sharingEmailFor(locals.user)) ??
			// the gateway's address only stands in when the row has none of its own
			(locals.user.email ? null : identity?.email) ??
			null,
		groups: identity?.groups ?? [],
		isAdmin: identity?.isAdmin === true,
	};
}

/** Reachable: owner, shared to this caller by email, or shared to one of their groups. */
export function mayReach(base: VectorStore, caller: Caller): boolean {
	if (ownedBy(base.ownerId, caller)) return true;
	return base.shares.some(
		(share) =>
			(share.kind === "user" && share.principal === caller.email) ||
			(share.kind === "group" && caller.groups.includes(share.principal))
	);
}

/**
 * One base this caller may reach, or 404/403 in the HTTP sense. `"owner"`
 * asks to change it: only the base's owner does (ADR 0137; the half-built
 * "editor" share role is gone), so a reader through a share gets the 403 and
 * anybody else the same 404 as for a base that does not exist.
 */
export async function reachableStore(
	storeId: string,
	caller: Caller,
	access: "read" | "owner" = "read"
): Promise<VectorStore> {
	let base: VectorStore | null = null;
	try {
		base = await collections.vectorStores.findOne({ _id: new ObjectId(storeId) });
	} catch {
		throw new KnowledgeError(404, "No such knowledge base.");
	}
	if (!base) throw new KnowledgeError(404, "No such knowledge base.");
	if (ownedBy(base.ownerId, caller)) return base;
	if (!mayReach(base, caller)) throw new KnowledgeError(404, "No such knowledge base.");
	if (access === "owner") {
		throw new KnowledgeError(
			403,
			"You can read this knowledge base, but only its owner can change it."
		);
	}
	return base;
}

/**
 * Every base in `storeIds` this caller may reach, in the order given, or a
 * 404 naming the first one that is missing or out of reach.
 *
 * One query rather than one per id: this runs on attach, where a body may
 * carry up to twenty ids, and the answer it needs is all-or-nothing — the
 * same rule `reachableStore` applies to a single id, applied to the batch.
 */
export async function reachableStores(storeIds: string[], caller: Caller): Promise<VectorStore[]> {
	const ids = storeIds.map((id) => {
		if (!/^[0-9a-f]{24}$/.test(id)) {
			throw new KnowledgeError(404, "No such knowledge base.");
		}
		return new ObjectId(id);
	});
	const rows = await collections.vectorStores.find({ _id: { $in: ids } }).toArray();
	const byId = new Map(rows.map((base) => [base._id.toString(), base]));
	for (const id of storeIds) {
		const base = byId.get(id);
		if (!base || !mayReach(base, caller)) {
			throw new KnowledgeError(404, "No such knowledge base.");
		}
	}
	return storeIds.map((id) => byId.get(id) as VectorStore);
}

// -- shapes the screens read --------------------------------------------------

interface FileCounts {
	in_progress: number;
	completed: number;
	failed: number;
	total: number;
}

async function fileCounts(storeId: ObjectId): Promise<FileCounts> {
	const rows = await collections.knowledgeDocuments
		.aggregate<{ _id: string; count: number }>([
			{ $match: { storeId } },
			{ $group: { _id: "$status", count: { $sum: 1 } } },
		])
		.toArray();
	const counts = { in_progress: 0, completed: 0, failed: 0, total: 0 };
	for (const row of rows) {
		const n = row.count;
		counts.total += n;
		if (row._id === "ready") counts.completed += n;
		else if (row._id === "failed") counts.failed += n;
		else counts.in_progress += n;
	}
	return counts;
}

export async function storeObject(
	base: VectorStore,
	caller: Caller,
	/** The project this base is the chat memory of; looked up when not given. */
	memoryOf?: MemoryBaseOwner | null
): Promise<{
	id: string;
	created_at: number;
	name: string;
	description: string;
	file_counts: { in_progress: number; completed: number; failed: number; total: number };
	dimensions: number | null;
	embedding_model: string | null;
	/** The owner chose this model; it does not follow the deployment's default. */
	embedding_chosen: boolean;
	/** The document reader chosen for this base's uploads; null follows the default. */
	reader_model: string | null;
	/** Indexed with another model or passage prefix than the deployment uses now. */
	stale: boolean;
	owned: boolean;
	role: string;
	/** Set when this is a project's own space: not attachable, not editable here. */
	memory_of: { project_id: string; project_name: string } | null;
}> {
	const deployment = await readConfig();
	const owner = memoryOf === undefined ? await memoryBaseOwner(base._id.toString()) : memoryOf;
	const owned = ownedBy(base.ownerId, caller);
	return {
		id: base._id.toString(),
		created_at: base.createdAt.getTime(),
		name: base.name,
		description: base.description ?? "",
		file_counts: await fileCounts(base._id),
		dimensions: base.dimensions ?? null,
		embedding_model: base.embeddingModel ?? null,
		embedding_chosen: base.embeddingChosen === true,
		reader_model: base.readerModel ?? null,
		// The admin screen's rule: a base with nothing indexed is not stale.
		stale:
			!base.embeddingChosen &&
			base.dimensions !== null &&
			((base.embeddingModel || null) !== deployment.embeddingModel ||
				passagePrefixChanged(base.passagePrefix, deployment.passagePrefix)),
		owned,
		role: owned ? "owner" : "viewer",
		memory_of: owner ? { project_id: owner.projectId, project_name: owner.projectName } : null,
	};
}

function documentObject(
	document: KnowledgeDocument,
	filename: string | null
): {
	id: string;
	created_at: number;
	status: string;
	title: string;
	filename: string | null;
	file_id: string | null;
	source_ref: string | null;
	chunk_count: number;
	error: string | null;
	/** The reader that read this file, when recorded. */
	reader_model: string | null;
	/** The chosen reader was unavailable, so the default read it. */
	reader_fallback: boolean;
} {
	return {
		id: document._id.toString(),
		created_at: document.createdAt.getTime(),
		status: document.status,
		title: document.title,
		filename: filename ?? document.filename ?? null,
		file_id: document.fileId?.toString() ?? null,
		source_ref: document.sourceRef ?? null,
		chunk_count: document.chunkCount,
		error: indexErrorForUser(document.error),
		reader_model: document.readerModel ?? null,
		reader_fallback: document.readerFallback === true,
	};
}

export async function statusObject(
	caller: Caller,
	token: string | undefined
): Promise<{
	enabled: boolean;
	ready: boolean;
	embedding_model: string | null;
	/** The embedding models this user may choose among, for the per-base selector. */
	embedding_models: string[];
	/** The document readers this user may choose among (the gateway's OCR models). */
	reader_models: string[];
	/** The deployment's default reader, what "Default" resolves to; null when none. */
	reader_default: string | null;
	max_upload_bytes: number;
	detail: string | null;
}> {
	const config = await readConfig();
	const readers = await readerModelsFor(token);
	const { resolveExtractorModel } = await import("#lib/server/files/extractDocument.ts");
	const readerDefault = token ? await resolveExtractorModel(token).catch(() => null) : null;
	let detail: string | null = null;
	const mine = await embeddingModelsFor(token);
	if (config.embeddingModel && mine && !mine.includes(config.embeddingModel)) {
		// The model must exist in the caller's catalogue: a name the gateway
		// does not know would fail on first use, and saying so now is kinder.
		detail = `The default search model “${config.embeddingModel}” is no longer available.`;
	} else if (!config.embeddingModel && !(mine && mine.length > 0)) {
		// Only when there is neither a default nor anything to choose per base.
		detail =
			"No default search model is set up yet. An administrator can choose one under Administration, Knowledge.";
	}
	return {
		enabled: true,
		ready: !detail,
		embedding_model: config.embeddingModel,
		embedding_models: mine ?? [],
		reader_models: (readers ?? []).map((model) => model.id),
		reader_default: readerDefault,
		max_upload_bytes: MAX_UPLOAD_BYTES,
		detail,
	};
}

// -- the administration screen ------------------------------------------------

/**
 * The whole of what the admin Knowledge screen renders, in the shape its page
 * reads (ADR 0070). `statusObject` above answers the *user-facing* Knowledge
 * screen and stops at the pipeline's own readiness; this one adds the things
 * only an administrator decides or needs to see: the catalogue's embedding
 * and OCR models to choose among, every base in the deployment (not just the
 * caller's), which of those are stranded on an older embedding model, and the
 * append-only history of configuration changes.
 *
 * The screen renders `status.bases.length`, `status.available_embedding_models.length`
 * and friends unguarded, so every field here is part of a contract with the
 * page: a missing one is not a smaller answer, it is a TypeError that leaves
 * the screen on "Loading…" forever — which is exactly what a partial object
 * produced before this shape was written.
 */
export async function adminStatus(token: string | undefined): Promise<{
	enabled: boolean;
	ready: boolean;
	embedding_model: string | null;
	passage_prefix: string;
	query_prefix: string;
	extractor_model: string | null;
	/** Why `extractor_model` is what it is: `"env"` and the picker is fixed
	 * and read-only; `"stored"` an administrator's own choice; the other two
	 * are what "nothing chosen" resolved to. */
	extractor_source: ExtractorSource;
	vector_store: string;
	chunk_chars: number;
	chunk_overlap: number;
	max_upload_bytes: number;
	source: string;
	propagation_seconds: number;
	detail: string | null;
	available_embedding_models: string[];
	available_extractor_models: ExtractorCandidate[];
	bases: {
		id: string;
		name: string;
		description: string;
		owner_email: string | null;
		group_name: string | null;
		embedding_model: string | null;
		dimensions: number | null;
		document_count: number;
		chunk_count: number;
		failed_count: number;
		stale: boolean;
		/** Stale because of the passage prefix alone (the model matches). */
		prefix_stale: boolean;
		/** The project whose chat memory this base is, if it is one. */
		memory_of: { project_id: string; project_name: string } | null;
		share_count: number;
		created_at: number;
	}[];
	stale_base_count: number;
	history: {
		id: string;
		embedding_model: string | null;
		passage_prefix: string;
		query_prefix: string;
		extractor_model: string | null;
		chunk_chars: number;
		chunk_overlap: number;
		reason: string;
		changed_by: string | null;
		created_at: number;
	}[];
}> {
	const pipeline = await readConfig();

	// One catalogue fetch answers both "which models may be chosen" and the
	// readiness probe. `include=ocr` alongside the ordinary kinds is what
	// surfaces this deployment's own local extractor (Pystino's `?include=ocr`,
	// hidden from a plain `GET /v1/models`) with its `local` flag, so the
	// picker below can pre-select it. Without a token (no OIDC session behind
	// this request) the lists are empty and the screen says so in its own
	// words — better than refusing to render what is still true.
	let detail: string | null = null;
	let embeddingModels: string[] = [];
	let extractorCandidates: ExtractorCandidate[] = [];
	if (!pipeline.embeddingModel) {
		detail =
			"No default embedding model has been chosen. Users can still choose one for each knowledge base.";
	}
	// Listed either way: with no model chosen yet, the pickers are how one gets chosen.
	if (token) {
		try {
			const models = await gateway.get<{
				data: { id: string; kind?: string; local?: boolean }[];
			}>(token, "models?include=chat,embedding,image,ocr");
			const ids = models.data.map((model) => model.id);
			embeddingModels = models.data
				.filter((model) => model.kind === "embedding")
				.map((model) => model.id);
			extractorCandidates = models.data
				.filter((model) => model.kind === "ocr")
				.map((model) => ({ id: model.id, local: model.local === true }));
			if (pipeline.embeddingModel && !ids.includes(pipeline.embeddingModel)) {
				detail = `The default embedding model “${pipeline.embeddingModel}” is not in the gateway's model list.`;
			}
		} catch (err) {
			logger.warn({ err }, "knowledge_status_model_probe_failed");
		}
	}

	const envExtractorModel = appConfig.CHAT_OCR_MODEL?.trim() || null;
	const extractorResolution = resolveExtractor({
		envModel: envExtractorModel,
		storedModel: pipeline.extractorModel?.trim() || null,
		candidates: extractorCandidates,
	});

	// Every base, not the caller's: this is the deployment's administrator
	// looking at the deployment's pipeline. One aggregate over the documents
	// and one lookup over the owners, rather than a query per base.
	const rows = await collections.vectorStores.find().sort({ createdAt: -1 }).toArray();
	const owners = await usersByOwnerKey(rows.map((row) => row.ownerId));
	const counts = await collections.knowledgeDocuments
		.aggregate<{ _id: ObjectId; documents: number; chunks: number; failed: number }>([
			{
				$group: {
					_id: "$storeId",
					documents: { $sum: 1 },
					chunks: { $sum: "$chunkCount" },
					failed: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } },
				},
			},
		])
		.toArray();
	const byStore = new Map(counts.map((row) => [row._id.toString(), row]));

	const memory = await memoryBaseOwners();
	const bases = rows.map((base) => {
		const memoryOf = memory.get(base._id.toString());
		const row = byStore.get(base._id.toString());
		// A base with nothing indexed is not stale: it has no vectors to be
		// comparable with the current model, and calling it stale would send
		// somebody to re-embed an empty base.
		const chosen = base.embeddingChosen === true;
		const modelStale = !chosen && (base.embeddingModel || null) !== pipeline.embeddingModel;
		const prefixStale = !chosen && passagePrefixChanged(base.passagePrefix, pipeline.passagePrefix);
		const stale = base.dimensions !== null && (modelStale || prefixStale);
		return {
			id: base._id.toString(),
			name: base.name,
			description: base.description ?? "",
			owner_email: owners.get(ownerIdentity(base.ownerId))?.email ?? null,
			group_name: null,
			embedding_model: base.embeddingModel || null,
			dimensions: base.dimensions ?? null,
			document_count: row?.documents ?? 0,
			chunk_count: row?.chunks ?? 0,
			failed_count: row?.failed ?? 0,
			stale,
			prefix_stale: stale && !modelStale,
			memory_of: memoryOf
				? { project_id: memoryOf.projectId, project_name: memoryOf.projectName }
				: null,
			share_count: base.shares.length,
			created_at: base.createdAt.getTime(),
		};
	});

	const history = (
		await collections.knowledgeConfigHistory.find().sort({ createdAt: -1 }).limit(20).toArray()
	).map((entry) => ({
		id: (entry._id ?? new ObjectId()).toString(),
		embedding_model: entry.embeddingModel ?? null,
		passage_prefix: entry.passagePrefix ?? "",
		query_prefix: entry.queryPrefix ?? "",
		extractor_model: entry.extractorModel ?? null,
		chunk_chars: entry.chunkChars,
		chunk_overlap: entry.chunkOverlap,
		reason: entry.reason || "",
		changed_by: entry.changedBy ?? null,
		created_at: entry.createdAt.getTime(),
	}));

	return {
		enabled: true,
		ready: configReady(pipeline) && !detail,
		embedding_model: pipeline.embeddingModel,
		passage_prefix: pipeline.passagePrefix ?? "",
		query_prefix: pipeline.queryPrefix ?? "",
		// What extraction will actually use — env, then the stored choice, then
		// this deployment's own local extractor, then the first reader, then
		// none (`resolveExtractor`) — so the screen never shows a reader that
		// is not what an upload would actually be sent to.
		extractor_model: extractorResolution.model,
		extractor_source: extractorResolution.source,
		vector_store: "pgvector — this deployment's own Postgres (ADR 0070)",
		chunk_chars: pipeline.chunkChars,
		chunk_overlap: pipeline.chunkOverlap,
		max_upload_bytes: MAX_UPLOAD_BYTES,
		// The row is Mongo, read per request: no cache, no propagation delay.
		source: "console",
		propagation_seconds: 0,
		detail,
		available_embedding_models: embeddingModels,
		available_extractor_models: extractorCandidates,
		bases,
		stale_base_count: bases.filter((base) => base.stale).length,
		history,
	};
}

// -- stores ------------------------------------------------------------------

export async function listStores(
	caller: Caller
): Promise<{ data: Awaited<ReturnType<typeof storeObject>>[] }> {
	const rows = await collections.vectorStores.find().sort({ createdAt: -1 }).toArray();
	const mine = rows.filter((base) => mayReach(base, caller));
	const memory = await memoryBaseOwners();
	const objects = await Promise.all(
		mine.map((base) => storeObject(base, caller, memory.get(base._id.toString()) ?? null))
	);
	return { data: objects };
}

export async function createStore(
	caller: Caller,
	body: {
		name: string;
		description?: string;
		embedding_model?: string | null;
		/** The document reader for this base's uploads; "" or absent follows the default. */
		reader_model?: string | null;
	},
	token?: string
): Promise<Awaited<ReturnType<typeof storeObject>>> {
	const config = await readConfig();
	if (!body.name?.trim()) throw new KnowledgeError(400, "A name is required.");
	const choice = await resolveChosenModel(body.embedding_model, token, config);
	const reader = await validateReader(body.reader_model, token);
	// The geometry is copied onto the row, not read at ingestion time: a later
	// change to the deployment's defaults cannot re-chunk half of an existing
	// base (ADR 0070).
	const base: VectorStore = {
		_id: new ObjectId(),
		name: body.name.trim().slice(0, 200),
		description: body.description?.slice(0, 2000),
		ownerId: await writeOwnerKey(caller.userId),
		embeddingModel: choice.model,
		...(choice.chosen ? { embeddingChosen: true } : {}),
		...(reader ? { readerModel: reader.model, readerLocal: reader.local } : {}),
		passagePrefix: choice.passagePrefix,
		queryPrefix: choice.queryPrefix,
		dimensions: null,
		chunkChars: config.chunkChars,
		chunkOverlap: config.chunkOverlap,
		shares: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	};
	await collections.vectorStores.insertOne(base);
	return storeObject(base, caller, null);
}

/**
 * Change a base's document reader (`""` follows the deployment's default).
 * Owner only, like uploading. It applies to files uploaded from now
 * on: documents already read are left as they are (`rereadDocument` reads
 * one again).
 */
export async function updateStoreReader(
	storeId: string,
	caller: Caller,
	token: string | undefined,
	readerModel: unknown
): Promise<Awaited<ReturnType<typeof storeObject>>> {
	const base = await reachableStore(storeId, caller, "owner");
	const reader = await validateReader(readerModel, token);
	await collections.vectorStores.updateOne(
		{ _id: base._id },
		reader
			? {
					$set: { readerModel: reader.model, readerLocal: reader.local, updatedAt: new Date() },
				}
			: { $unset: { readerModel: "", readerLocal: "" }, $set: { updatedAt: new Date() } }
	);
	const live = (await collections.vectorStores.findOne({ _id: base._id })) ?? base;
	return storeObject(live, caller);
}

export async function deleteStore(storeId: string, caller: Caller): Promise<void> {
	const base = await reachableStore(storeId, caller, "owner");
	if (!ownedBy(base.ownerId, caller)) {
		throw new KnowledgeError(403, "Only the owner can delete a knowledge base.");
	}
	// A project's own space holds the files its members added, not just
	// regenerable transcripts: it goes with the project, never by itself.
	if (await memoryBaseOwner(base._id.toString())) {
		throw new KnowledgeError(
			409,
			"This is a project's own search index. Remove files on the project's page; the index goes with the project."
		);
	}
	await deleteDerived({ storeIds: base._id, dropStores: true });
}

// -- ingestion ---------------------------------------------------------------

async function embedChunks(
	token: string,
	base: VectorStore,
	texts: string[],
	kind: "passage" | "query" = "passage"
): Promise<number[][]> {
	const model = base.embeddingModel;
	if (!model) {
		throw new KnowledgeError(400, INDEX_SENTENCES.baseWithoutModel);
	}
	// Batched: one call per document, in slices the gateway will accept. A base
	// that has indexed before knows its width — every embed for it asks for
	// exactly that, so a query vector and the stored ones are comparable.
	const prefix =
		kind === "passage" ? (base.passagePrefix ?? "") : prefixFor(kind, base, await readConfig());
	const out: number[][] = [];
	for (let i = 0; i < texts.length; i += 32) {
		out.push(
			...(await embed(token, model, texts.slice(i, i + 32), base.dimensions ?? undefined, prefix))
		);
	}
	// A provider that ignores `dimensions` answers at the native width. For a
	// known MRL model the vector is cut and renormalised here, so documents and
	// queries (both come through this function) share one space; anything else
	// is left wide and fails honestly further on.
	const target = base.dimensions;
	const native = out[0]?.length ?? 0;
	if (target && native > target && isMrlModel(model)) {
		const key = `${base._id.toString()}:${model}`;
		if (!truncationLogged.has(key)) {
			truncationLogged.add(key);
			logger.info(
				{ base: base._id.toString(), model, native, truncatedTo: target },
				"knowledge_embedding_truncated: provider ignored dimensions"
			);
		}
		return out.map((v) => truncateRenormalise(v, target));
	}
	return out;
}

/** Bases already logged as truncated, so the line is once per base, not per call. */
const truncationLogged = new Set<string>();

async function upsertChunks(
	model: string,
	storeId: ObjectId,
	documentId: ObjectId,
	chunks: { ordinal: number; text: string }[],
	vectors: number[][]
): Promise<void> {
	// First write in this process creates the tables and indexes.
	const { ensureSchema } = await import("./db");
	await ensureSchema();
	await withClient(async (client) => {
		await client.query("BEGIN");
		try {
			// One writer per document at a time: under READ COMMITTED a second
			// transaction's delete cannot see the first's uncommitted inserts, so
			// two concurrent indexings would each leave a full set of chunks. Held
			// until commit, the second waits and then deletes the first's.
			await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
				toUuid(documentId.toString()),
			]);
			await client.query("DELETE FROM knowledge_chunks WHERE document_id = $1", [
				toUuid(documentId.toString()),
			]);
			for (let i = 0; i < chunks.length; i++) {
				const vector = vectors[i];
				const dims = vector.length;
				if (!INDEXED_DIMENSIONS.includes(dims as (typeof INDEXED_DIMENSIONS)[number])) {
					throw new KnowledgeError(400, tooWideMessage(dims, INDEXED_DIMENSIONS, model));
				}
				await client.query(
					`INSERT INTO knowledge_chunks
						(store_id, document_id, ordinal, text, token_count, embedding, dimensions)
					 VALUES ($1, $2, $3, $4, $5, $6::vector, $7)`,
					[
						toUuid(storeId.toString()),
						toUuid(documentId.toString()),
						chunks[i].ordinal,
						chunks[i].text,
						Math.ceil(chunks[i].text.length / 4),
						`[${vector.map((v) => (Number.isFinite(v) ? v : 0)).join(",")}]`,
						dims,
					]
				);
			}
			await client.query("COMMIT");
		} catch (err) {
			await client.query("ROLLBACK");
			throw err;
		}
	});
}

/**
 * Background ingestion: the upload overlay returns once the document row
 * exists, and the OCR+embedding work finishes behind it.
 *
 * An in-process queue, two at a time: each ingest can hold a ~20 MB PDF plus
 * its ~27 MB base64 while extracting, so N files must not mean N parallel
 * ingests on a small box. Fire-and-forget by contract — `startIngest`
 * returns void — so the `.catch` on the `ingestDocument` promise is load
 * bearing: a delete mid-ingest rejects (the post-ingest checks throw), and a
 * bare void promise would take the process down as an unhandled rejection.
 */
export const BACKGROUND_INGEST_CONCURRENCY = 2;

/** What one queued ingest is asked to do beyond indexing the row's text. */
export interface IngestOptions {
	/** Read the stored original again instead of using the text on the row. */
	reread?: boolean;
	/**
	 * The document reader for this read. `undefined` (not given) means the
	 * base's own choice; `null` is an explicit "use the deployment default",
	 * which must not fall back to the base's reader.
	 */
	reader?: string | null;
	/** The reader given is a local one (see `extractDocument`'s `readerLocal`). */
	readerLocal?: boolean;
}

const backgroundQueue: {
	id: ObjectId;
	token: string;
	done?: () => void | Promise<void>;
	opts?: IngestOptions;
}[] = [];
let backgroundRunning = 0;

async function pumpBackgroundIngest(): Promise<void> {
	const next = backgroundQueue.shift();
	if (!next) {
		backgroundRunning--;
		return;
	}
	await ingestDocument(next.id, next.token, next.opts).catch((err: unknown) =>
		logger.warn({ err, document: next.id.toString() }, "knowledge_background_ingest_failed")
	);
	// Settled, however it ended: a reindex counts these to release its claim.
	await Promise.resolve(next.done?.()).catch((err: unknown) =>
		logger.warn({ err }, "knowledge_background_done_failed")
	);
	void pumpBackgroundIngest();
}

/**
 * How a re-read hands work to the queue: an object so a test can stand in for
 * the extraction and embedding behind it.
 */
export const ingestQueue = { start: startIngest };

export function startIngest(
	documentId: ObjectId,
	token: string,
	done?: () => void | Promise<void>,
	opts?: IngestOptions
): void {
	backgroundQueue.push({ id: documentId, token, done, opts });
	if (backgroundRunning < BACKGROUND_INGEST_CONCURRENCY) {
		backgroundRunning++;
		void pumpBackgroundIngest();
	}
}

/**
 * Fail whatever a restart stranded: a `pending` row last touched before boot
 * whose ingest died with the old process. Nothing else can re-drive it — its
 * token is gone — so pending-forever would be a lie; failed names the fix
 * (upload again, or reindex). Rows touched after boot began are this
 * process's own and are left alone. Single chat process assumed.
 */
export async function failInterruptedIngests(bootedAt: Date): Promise<number> {
	const res = await collections.knowledgeDocuments.updateMany(
		// A file waiting for a token (`indexDeferred`) was never started: it is not interrupted.
		{ status: "pending", updatedAt: { $lt: bootedAt }, indexDeferred: { $ne: true } },
		{
			$set: {
				status: "failed",
				error: INDEX_SENTENCES.interrupted,
				updatedAt: new Date(),
			},
		}
	);
	return res.modifiedCount;
}

/** Has a reindex moved this base on since `base` was read? */
async function baseMovedOn(base: VectorStore): Promise<boolean> {
	const live = await collections.vectorStores.findOne(
		{ _id: base._id },
		{ projection: { embeddingGeneration: 1 } }
	);
	return (live?.embeddingGeneration ?? 0) !== (base.embeddingGeneration ?? 0);
}

const currentRow = (document: KnowledgeDocument) =>
	collections.knowledgeDocuments.findOne({ _id: document._id });

/**
 * Index one document's text: chunk, embed, store.
 *
 * Synchronous by decision: this deployment's documents are small, and a
 * background worker with its own failure surface is not worth it for a
 * twelve-page PDF. The document's status row is the progress record either way.
 */
export async function ingestDocument(
	documentId: ObjectId,
	token: string,
	opts: IngestOptions = {}
): Promise<KnowledgeDocument> {
	const document = await collections.knowledgeDocuments.findOne({ _id: documentId });
	if (!document) throw new KnowledgeError(404, "No such document.");
	const base = await collections.vectorStores.findOne({ _id: document.storeId });
	if (!base) throw new KnowledgeError(404, "No such knowledge base.");

	// Everything from here can fail, and every failure lands on the row: the
	// reading phase used to sit outside this try, so a document whose text
	// could not be extracted stayed `pending` forever — shown as in-progress,
	// polled forever, with the reason nowhere. Failed is a state, not a throw;
	// the caller gets the row either way and the list says what happened.
	try {
		let text = document.text;
		let readerUsed: { readerModel?: string; readerFallback?: boolean } = {};
		// A re-read ignores the text on the row and reads the stored original
		// again, with the reader it was asked for.
		if (opts.reread || text === undefined || text === null) {
			if (!document.fileId) {
				throw new KnowledgeError(400, INDEX_SENTENCES.noText);
			}
			// Re-read the stored bytes through the reading service. A reindex of a
			// file document whose text was lost re-pays the extraction; keeping the
			// text on the row is what makes the ordinary reindex cheap.
			const bytes = await readStoredFile(document.fileId);
			const { documentMime, extractDocument, isExtractableDocument } =
				await import("#lib/server/files/extractDocument.ts");
			const mime = documentMime(
				await storedFileMime(document.fileId),
				document.filename ?? "document"
			);
			if (!isExtractableDocument(mime)) {
				// Files stored before uploads were checked can be anything; only
				// text is indexed as text, the rest fails this one document.
				const { decodeText, refusalMessage } = await import("#lib/server/files/knowledgeUpload.ts");
				const decoded = decodeText(bytes);
				if (decoded === null) {
					throw new KnowledgeError(
						415,
						notTextSentence(document.filename ?? "This file", refusalMessage(bytes))
					);
				}
				text = decoded;
			} else {
				const extracted = await extractDocument({
					bytes: bytes.buffer.slice(
						bytes.byteOffset,
						bytes.byteOffset + bytes.byteLength
					) as ArrayBuffer,
					mime,
					filename: document.filename ?? "document",
					token,
					// The reader asked for (a re-read, where null is the explicit
					// default), else the base's own choice; none means the default.
					readerModel: opts.reader !== undefined ? opts.reader : (base.readerModel ?? null),
					readerLocal: opts.reader !== undefined ? opts.readerLocal : base.readerLocal,
				});
				// The reason travels verbatim: "no reader configured" and "this is
				// a scan" are different problems with different fixes, and the row
				// is the one place the person asking can see either.
				if (!extracted.ok) throw new KnowledgeError(extracted.status, extracted.reason);
				text = extracted.text;
				readerUsed = {
					...(extracted.readerModel ? { readerModel: extracted.readerModel } : {}),
					...(extracted.readerFallback ? { readerFallback: true } : {}),
				};
			}
			await collections.knowledgeDocuments.updateOne(
				{ _id: document._id },
				{
					$set: { text, chars: text.length, updatedAt: new Date(), ...readerUsed },
					// A text read has no reader; a re-read replaces what was recorded.
					$unset: {
						...(readerUsed.readerModel ? {} : { readerModel: "" }),
						...(readerUsed.readerFallback ? {} : { readerFallback: "" }),
					},
				}
			);
		}

		const chunks = chunkMarkdown(text, base.chunkChars, base.chunkOverlap);
		if (chunks.length === 0) {
			if (await baseMovedOn(base)) return (await currentRow(document)) ?? document;
			// Nothing to keep, and the old passages must not outlive the text
			// they came from: the replace happens in the same transaction as
			// every other one, with no rows to write.
			await upsertChunks(base.embeddingModel ?? "", base._id, document._id, [], []);
			await collections.knowledgeDocuments.updateOne(
				{ _id: document._id },
				{
					$set: {
						status: "ready",
						chunkCount: 0,
						error: "",
						indexedAt: new Date(),
						embeddingModel: base.embeddingModel,
						updatedAt: new Date(),
					},
				}
			);
			const settled = await collections.knowledgeDocuments.findOne({ _id: document._id });
			if (!settled) throw new KnowledgeError(500, INDEX_SENTENCES.removed);
			return settled;
		}
		let vectors = await embedChunks(
			token,
			base,
			chunks.map((chunk) => chunk.text)
		);
		// A model can speak wider than the store can index — this deployment's
		// qwen3-embedding-8b answers 4096, and no partial index covers that
		// (halfvec stops at 4000). MRL models accept a `dimensions` parameter
		// and truncate; asking for the largest width the schema covers below
		// the model's native keeps the base on the same index as every other,
		// and the base's recorded width is what every later embed — search
		// included — asks for. A model without MRL refuses the parameter and
		// the refusal lands on the row, which is the honest answer.
		// A reindex that began while this was embedding moved the base to
		// another model: these vectors belong to the old one and are dropped,
		// the document being the new run's to index.
		if (await baseMovedOn(base)) return (await currentRow(document)) ?? document;
		const width = vectors[0]?.length ?? 0;
		if (!INDEXED_DIMENSIONS.includes(width as (typeof INDEXED_DIMENSIONS)[number])) {
			const target = Math.max(...INDEXED_DIMENSIONS.filter((d) => d < width));
			if (!target) {
				throw new KnowledgeError(
					400,
					tooWideMessage(width, INDEXED_DIMENSIONS, base.embeddingModel ?? "")
				);
			}
			logger.info(
				{ base: base._id.toString(), native: width, truncatedTo: target },
				"knowledge_embedding_too_wide: asking the provider for a narrower vector"
			);
			base.dimensions = target;
			await collections.vectorStores.updateOne(
				{ _id: base._id },
				{ $set: { dimensions: target, updatedAt: new Date() } }
			);
			vectors = await embedChunks(
				token,
				base,
				chunks.map((chunk) => chunk.text)
			);
		}
		if (await baseMovedOn(base)) return (await currentRow(document)) ?? document;
		await upsertChunks(base.embeddingModel ?? "", base._id, document._id, chunks, vectors);
		// The source may have been deleted while it was being embedded (a
		// conversation deleted mid-index, a base dropped mid-reindex). The
		// delete found no chunks to remove, and these would outlive it.
		if (
			!(await collections.knowledgeDocuments.findOne(
				{ _id: document._id },
				{ projection: { _id: 1 } }
			))
		) {
			await withClient((client) =>
				client.query("DELETE FROM knowledge_chunks WHERE document_id = $1", [
					toUuid(document._id.toString()),
				])
			);
			throw new KnowledgeError(404, INDEX_SENTENCES.deleted);
		}
		if (base.dimensions === null || base.dimensions !== vectors[0].length) {
			await collections.vectorStores.updateOne(
				{ _id: base._id },
				{ $set: { dimensions: vectors[0].length, updatedAt: new Date() } }
			);
		}
		await collections.knowledgeDocuments.updateOne(
			{ _id: document._id },
			{
				$set: {
					status: "ready",
					chunkCount: chunks.length,
					error: "",
					indexedAt: new Date(),
					embeddingModel: base.embeddingModel,
					updatedAt: new Date(),
				},
			}
		);
	} catch (err) {
		const message =
			err instanceof GatewayCallFailed || err instanceof KnowledgeError
				? err.message
				: INDEX_SENTENCES.unprepared;
		logger.warn({ err, document: document._id.toString() }, "knowledge_ingest_failed");
		await collections.knowledgeDocuments.updateOne(
			{ _id: document._id },
			{ $set: { status: "failed", error: message, updatedAt: new Date() } }
		);
	}
	const finished = await collections.knowledgeDocuments.findOne({ _id: document._id });
	if (!finished) throw new KnowledgeError(500, INDEX_SENTENCES.removed);
	return finished;
}

function readStoredFile(fileId: ObjectId): Promise<Buffer> {
	return collections.blobStore.read("files", fileId);
}

async function storedFileMime(fileId: ObjectId): Promise<string> {
	const file = await collections.blobStore.stat("files", fileId);
	return (file?.metadata.mime as string | undefined) ?? "application/octet-stream";
}

/**
 * Store an upload for indexing: bytes into the chat's own GridFS, metadata
 * beside them. Returns the handle the attach call takes.
 */
export async function storeUpload(
	file: { name: string; bytes: Buffer; mime: string },
	ownerId: OwnerKey
): Promise<{ id: string; filename: string; bytes: number }> {
	if (file.bytes.length > MAX_UPLOAD_BYTES) {
		throw new KnowledgeError(
			413,
			`Files are limited to ${Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`
		);
	}
	// Decided from the bytes, not the browser's type: the stored type is the
	// sniffed one, and anything that is neither a document the reader can
	// extract nor text is refused here, before anything is stored.
	const { knowledgeUploadMime, refusalMessage } =
		await import("#lib/server/files/knowledgeUpload.ts");
	const mime = await knowledgeUploadMime(file.bytes, file.name);
	if (!mime) throw new KnowledgeError(415, refusalMessage(file.bytes));
	const id = new ObjectId();
	await collections.blobStore.put(
		"files",
		{
			id,
			filename: file.name,
			// The digest is what attachFile compares to tell a re-upload of the
			// same file from a new one.
			metadata: {
				mime,
				owner: (await writeOwnerKey(ownerId)).toString(),
				sha256: createHash("sha256").update(file.bytes).digest("hex"),
			},
		},
		file.bytes
	);
	return { id: id.toString(), filename: file.name, bytes: file.bytes.length };
}

/** Delete an upload that was never attached, or no longer needed. */
export async function deleteUpload(fileId: string, caller: Caller): Promise<void> {
	const file = await collections.blobStore.stat("files", new ObjectId(fileId));
	if (!file) throw new KnowledgeError(404, `No such file: ${fileId}`);
	if (!uploadedBy(file.metadata?.owner, caller)) {
		throw new KnowledgeError(404, `No such file: ${fileId}`);
	}
	await collections.blobStore.delete("files", new ObjectId(fileId));
}

// -- the API surface ----------------------------------------------------------

export async function attachFile(
	storeId: string,
	caller: Caller,
	token: string,
	body: { file_id: string; title?: string },
	/** `documentId` fixes the new row's id, so that the same call made twice makes one document. */
	opts?: { background?: boolean; documentId?: ObjectId }
): Promise<ReturnType<typeof documentObject>> {
	const base = await reachableStore(storeId, caller, "owner");
	const config = await readConfig();
	if (!base.embeddingModel && !configReady(config)) {
		throw new SearchModelMissingError(
			"No search model is set up yet, so documents cannot be made searchable. Ask your administrator."
		);
	}
	// The same gate, for the reading half: a file that cannot be read cannot
	// be indexed, and refusing before the row exists keeps the failure out of
	// the list of half-made things. The reader resolves from the same places
	// extraction will look, so passing here means the ingest below has one.
	const { NO_READER_MESSAGE, resolveExtractorModel } =
		await import("#lib/server/files/extractDocument.ts");
	if (!(await resolveExtractorModel(token))) {
		throw new KnowledgeError(503, NO_READER_MESSAGE);
	}
	const fileId = new ObjectId(body.file_id);
	const stored = await collections.blobStore.stat("files", fileId);
	// A file belongs to one person: indexing somebody else's upload into a
	// base you happen to be able to edit would read their document through
	// search.
	if (!stored || !uploadedBy(stored.metadata?.owner, caller)) {
		throw new KnowledgeError(404, `No such file: ${body.file_id}`);
	}
	// The same file again is the same document: a second upload of identical
	// bytes into one base would index every passage twice and make every
	// search return both copies. A twin that failed is tried again, so a
	// retry is still a retry.
	const sha = stored.metadata?.sha256 as string | undefined;
	const inStore = await collections.knowledgeDocuments
		.find({ storeId: base._id, fileId: { $exists: true } })
		.toArray();
	const sameBytes = sha
		? new Set(
				(
					await collections.blobStore.find("files", {
						_id: { $in: inStore.flatMap((d) => (d.fileId ? [d.fileId] : [])) },
						"metadata.sha256": sha,
					})
				).map((f) => f.id.toString())
			)
		: new Set<string>();
	const twin = inStore.find(
		(d) => d.fileId?.equals(fileId) || sameBytes.has(d.fileId?.toString() ?? "")
	);
	if (twin) {
		if (!twin.fileId?.equals(fileId)) {
			await collections.blobStore.delete("files", fileId).catch(() => undefined);
		}
		if (opts?.background) {
			if (twin.status === "failed") {
				// Claim first: two quick retries both see `failed`, and only
				// the winner re-pays the extraction — the loser returns the
				// twin as its sibling's ingest drives it.
				const claimed = await collections.knowledgeDocuments.updateOne(
					{ _id: twin._id, status: "failed" },
					{ $set: { status: "pending", error: "", updatedAt: new Date() } }
				);
				if (claimed.modifiedCount === 1) ingestQueue.start(twin._id, token);
			}
			const current = await collections.knowledgeDocuments.findOne({ _id: twin._id });
			return documentObject(current ?? twin, null);
		}
		const settled = twin.status === "failed" ? await ingestDocument(twin._id, token) : twin;
		return documentObject(settled, null);
	}
	const document: KnowledgeDocument = {
		_id: opts?.documentId ?? new ObjectId(),
		storeId: base._id,
		fileId,
		filename: stored.filename ?? body.title ?? "document",
		title: body.title || stored.filename || "document",
		chars: 0,
		chunkCount: 0,
		status: "pending",
		error: "",
		embeddingModel: null,
		indexedAt: null,
		createdAt: new Date(),
		updatedAt: new Date(),
	};
	try {
		await collections.knowledgeDocuments.insertOne(document);
	} catch (err) {
		if (!opts?.documentId || (err as { code?: number }).code !== 11000) throw err;
		// The other call got there first: its row stands, this call's copy of the file goes.
		const first = await collections.knowledgeDocuments.findOne({
			_id: opts.documentId,
			storeId: base._id,
		});
		if (!first) throw err;
		if (!first.fileId?.equals(fileId)) {
			await collections.blobStore.delete("files", fileId).catch(() => undefined);
		}
		return documentObject(first, null);
	}
	if (opts?.background) {
		// The row is the response: the file-sweep grace and twin dedup both
		// read it, and the overlay is already unblocked. Ingest follows.
		ingestQueue.start(document._id, token);
		return documentObject(document, stored.filename ?? null);
	}
	const ingested = await ingestDocument(document._id, token);
	return documentObject(ingested, stored.filename ?? null);
}

export async function addText(
	storeId: string,
	caller: Caller,
	token: string,
	body: { text: string; title?: string; source_ref?: string },
	opts?: { background?: boolean }
): Promise<ReturnType<typeof documentObject>> {
	const base = await reachableStore(storeId, caller, "owner");
	const config = await readConfig();
	if (!base.embeddingModel && !configReady(config)) {
		throw new SearchModelMissingError(
			"No search model is set up yet, so documents cannot be made searchable. Ask your administrator."
		);
	}
	let document = body.source_ref
		? await collections.knowledgeDocuments.findOne({
				storeId: base._id,
				sourceRef: body.source_ref,
			})
		: null;

	if (!document) {
		const fresh = {
			_id: new ObjectId(),
			storeId: base._id,
			sourceRef: body.source_ref,
			title: body.title || body.source_ref || "text",
			chars: body.text.length,
			chunkCount: 0,
			status: "pending",
			error: "",
			embeddingModel: null,
			indexedAt: null,
			createdAt: new Date(),
			updatedAt: new Date(),
		} satisfies KnowledgeDocument;
		try {
			await collections.knowledgeDocuments.insertOne(fresh);
			document = fresh;
		} catch (err) {
			// Two turns of one conversation can both find nothing and both insert;
			// the unique (storeId, sourceRef) index refuses the second, which then
			// replaces the first's document like any later turn would.
			if (!body.source_ref || (err as { code?: number }).code !== 11000) throw err;
			document = await collections.knowledgeDocuments.findOne({
				storeId: base._id,
				sourceRef: body.source_ref,
			});
			if (!document) throw err;
		}
	}
	// Replacing needs no delete here: the old chunks stay searchable until the
	// new ones commit, and `upsertChunks` swaps them in one transaction. A
	// delete up front would make an embedding failure cost the whole memory.
	await collections.knowledgeDocuments.updateOne(
		{ _id: document._id },
		{
			$set: {
				text: body.text,
				chars: body.text.length,
				title: body.title || document.title,
				status: "pending",
				error: "",
				indexedAt: null,
				updatedAt: new Date(),
			},
		}
	);
	if (opts?.background) {
		startIngest(document._id, token);
		const current = await collections.knowledgeDocuments.findOne({ _id: document._id });
		return documentObject(current ?? document, null);
	}
	const ingested = await ingestDocument(document._id, token);
	return documentObject(ingested, null);
}

/**
 * Put a failure on the document list, where a failed file would show: the row
 * for `sourceRef`, marked `failed` with the reason. For the failures that never
 * reach `ingestDocument` (which records its own). Best effort — this runs in a
 * catch, and a failure to report a failure is only logged.
 */
export async function markIndexFailed(
	storeId: ObjectId,
	sourceRef: string,
	title: string,
	message: string
): Promise<void> {
	try {
		await collections.knowledgeDocuments.updateOne(
			{ storeId, sourceRef },
			{
				$set: { status: "failed", error: message, updatedAt: new Date() },
				$setOnInsert: {
					_id: new ObjectId(),
					title,
					chars: 0,
					chunkCount: 0,
					embeddingModel: null,
					indexedAt: null,
					createdAt: new Date(),
				},
			},
			{ upsert: true }
		);
	} catch (err) {
		logger.warn({ err, sourceRef }, "knowledge_mark_failed_unrecorded");
	}
}

export async function listDocuments(
	storeId: string,
	caller: Caller
): Promise<{ data: ReturnType<typeof documentObject>[] }> {
	const base = await reachableStore(storeId, caller);
	const rows = await collections.knowledgeDocuments
		.find({ storeId: base._id })
		.sort({ createdAt: -1 })
		.toArray();
	return { data: rows.map((row) => documentObject(row, null)) };
}

/**
 * The indexed text of one document, for mounting into the browser's code
 * execution runtime.
 *
 * This is the retrieval payload, not the original upload: what a question
 * against this base can see is exactly what the runtime gets, and the
 * gateway forwarder's decision not to serve raw uploaded bytes back through
 * this origin stands. Access is the same viewer-level check every other
 * read takes, and the 50 MB runtime cap is enforced here too — a refusal
 * with the number in it, not a truncated payload.
 */
export async function readDocumentText(
	storeId: string,
	documentId: string,
	caller: Caller
): Promise<{ id: string; title: string; filename: string | null; text: string; chars: number }> {
	const base = await reachableStore(storeId, caller);
	let id: ObjectId;
	try {
		id = new ObjectId(documentId);
	} catch {
		throw new KnowledgeError(404, "No such document.");
	}
	const document = await collections.knowledgeDocuments.findOne({
		_id: id,
		storeId: base._id,
	});
	if (!document) throw new KnowledgeError(404, "No such document.");
	if (typeof document.text !== "string") {
		throw new KnowledgeError(
			409,
			`"${document.title}" has no indexed text yet (status: ${document.status}).`
		);
	}
	const { MAX_FILE_BYTES } = await import("#lib/utils/execution/protocol.ts");
	if (Buffer.byteLength(document.text, "utf8") > MAX_FILE_BYTES) {
		throw new KnowledgeError(
			413,
			`"${document.title}" is larger than the 50 MB the execution runtime accepts.`
		);
	}
	return {
		id: document._id.toString(),
		title: document.title,
		filename: document.filename ?? null,
		text: document.text,
		chars: document.chars,
	};
}

/**
 * The Knowledge screen's preview: the document's extracted markdown, exactly
 * as retrieval sees it.
 *
 * A read of `knowledge_documents.text`, never a re-extraction — `/v1/ocr` is
 * priced per page, so reading the stored text back is free and re-reading the
 * file would bill the same pages again. Same viewer-level gate and same shape
 * as `readDocumentText` by construction: this is the document-facing route's
 * name for that read, distinct from the runtime's `.../content` mount.
 */
export async function readDocumentPreview(
	storeId: string,
	documentId: string,
	caller: Caller
): Promise<{ id: string; title: string; filename: string | null; text: string; chars: number }> {
	return readDocumentText(storeId, documentId, caller);
}

/**
 * The largest original a download serves, in bytes. Every stored file arrived
 * through `storeUpload`, which refuses anything over `MAX_UPLOAD_BYTES`, so
 * this cap never blocks a legitimate download — it bounds the GridFS read
 * against entries that did not arrive that way.
 */
export const MAX_DOWNLOAD_BYTES = MAX_UPLOAD_BYTES;

/**
 * The Knowledge screen's download: the document's original bytes from the
 * chat's own GridFS.
 *
 * Viewer-level gate, like every other read — the owner and viewer shares may
 * fetch, anyone else gets the same 404 as an unreachable store. A text-only
 * document (a pasted note, a transcript) has no original bytes, so there is
 * nothing to serve and the answer is 404, not an empty file. The caller
 * serves the bytes with an attachment disposition, never inline.
 */
export async function readDocumentDownload(
	storeId: string,
	documentId: string,
	caller: Caller
): Promise<{ bytes: Buffer; filename: string; mime: string; size: number }> {
	const base = await reachableStore(storeId, caller);
	let id: ObjectId;
	try {
		id = new ObjectId(documentId);
	} catch {
		throw new KnowledgeError(404, "No such document.");
	}
	const document = await collections.knowledgeDocuments.findOne({
		_id: id,
		storeId: base._id,
	});
	if (!document) throw new KnowledgeError(404, "No such document.");
	if (!document.fileId) {
		throw new KnowledgeError(404, `"${document.title}" has no original file to download.`);
	}
	const stored = await collections.blobStore.stat("files", document.fileId);
	if (!stored) throw new KnowledgeError(404, "No such document.");
	// The declared length first: refusing before the body is read, the same
	// boundary the upload and execution paths enforce, rather than streaming
	// the whole file and discarding it.
	if (stored.length > MAX_DOWNLOAD_BYTES) {
		throw new KnowledgeError(
			413,
			`"${document.title}" is larger than the ${Math.floor(MAX_DOWNLOAD_BYTES / (1024 * 1024))} MB download limit.`
		);
	}
	const bytes = await readStoredFile(document.fileId);
	if (bytes.length > MAX_DOWNLOAD_BYTES) {
		throw new KnowledgeError(
			413,
			`"${document.title}" is larger than the ${Math.floor(MAX_DOWNLOAD_BYTES / (1024 * 1024))} MB download limit.`
		);
	}
	return {
		bytes,
		filename: document.filename ?? stored.filename ?? "document",
		mime: (stored.metadata?.mime as string | undefined) ?? "application/octet-stream",
		size: bytes.length,
	};
}

export async function deleteDocument(
	storeId: string,
	documentId: string,
	caller: Caller
): Promise<void> {
	await reachableStore(storeId, caller, "owner");
	// Scoped to the store the caller may edit: a document id from another
	// base is nothing of theirs to delete.
	const document = await collections.knowledgeDocuments.findOne({
		_id: new ObjectId(documentId),
		storeId: new ObjectId(storeId),
	});
	if (!document) return;
	await deleteDerived({ documentIds: document._id });
}

/**
 * Index one failed document again. Same permission as uploading (the owner's), scoped to the base so a document id from another base is a 404. The
 * row is claimed (`failed` -> `pending`) before the work starts, so two quick
 * clicks pay once; the ingest then runs behind the response and the status is
 * the progress record.
 *
 * It does not move the base to the current model or prefixes: that is
 * reindex's deliberate act, and the document is embedded with what the base
 * was indexed with (model and passage prefix), so it matches the base's
 * other vectors. A stale base is brought forward by Reindex.
 */
export async function retryDocument(
	storeId: string,
	documentId: string,
	caller: Caller,
	token: string
): Promise<ReturnType<typeof documentObject>> {
	const base = await reachableStore(storeId, caller, "owner");
	if (!/^[0-9a-f]{24}$/.test(documentId)) throw new KnowledgeError(404, "No such document.");
	const config = await readConfig();
	if (!base.embeddingModel && !configReady(config)) {
		throw new SearchModelMissingError(
			"No search model is set up yet, so documents cannot be made searchable. Ask your administrator."
		);
	}
	const document = await collections.knowledgeDocuments.findOne({
		_id: new ObjectId(documentId),
		storeId: base._id,
	});
	if (!document) throw new KnowledgeError(404, "No such document.");
	if (document.status === "failed") {
		const claimed = await collections.knowledgeDocuments.updateOne(
			{ _id: document._id, status: "failed" },
			{ $set: { status: "pending", error: "", updatedAt: new Date() } }
		);
		if (claimed.modifiedCount === 1) startIngest(document._id, token);
	}
	const current = await collections.knowledgeDocuments.findOne({ _id: document._id });
	return documentObject(current ?? document, null);
}

/**
 * Read one file document again with a chosen reader, then re-embed it.
 *
 * The stored original (the GridFS `fileId`) is extracted afresh and the text
 * on the row replaced; the work runs on the background ingest queue behind the
 * response, and the row's status is the progress record. The owner's,
 * like uploading. Claimed like a retry (`ready` or `failed` becomes
 * `pending`, once), so two quick clicks pay once and a document already being
 * indexed is a 409. A base moved to another embedding model while it runs
 * drops this write as any ingest does (the generation check).
 *
 * Refused for a document with no stored file (pasted text, a past chat) and
 * for a stored file that is plain text: nothing there is extracted.
 */
export async function rereadDocument(
	storeId: string,
	documentId: string,
	caller: Caller,
	token: string,
	readerModel: unknown
): Promise<ReturnType<typeof documentObject>> {
	const base = await reachableStore(storeId, caller, "owner");
	if (!/^[0-9a-f]{24}$/.test(documentId)) throw new KnowledgeError(404, "No such document.");
	const document = await collections.knowledgeDocuments.findOne({
		_id: new ObjectId(documentId),
		storeId: base._id,
	});
	if (!document) throw new KnowledgeError(404, "No such document.");
	if (!document.fileId) {
		throw new KnowledgeError(
			400,
			"This document is text without an original file, so there is nothing to read again."
		);
	}
	const { documentMime, isExtractableDocument } =
		await import("#lib/server/files/extractDocument.ts");
	const mime = documentMime(await storedFileMime(document.fileId), document.filename ?? "document");
	if (!isExtractableDocument(mime)) {
		throw new KnowledgeError(400, "This file is plain text, so there is nothing to read again.");
	}
	// Not given (undefined) is the base's own reader; "" or null is an explicit
	// choice of the deployment default.
	const reader = readerModel === undefined ? undefined : await validateReader(readerModel, token);
	const claimed = await collections.knowledgeDocuments.updateOne(
		{ _id: document._id, status: { $in: ["ready", "failed"] } },
		{ $set: { status: "pending", error: "", updatedAt: new Date() } }
	);
	if (claimed.modifiedCount === 0) {
		throw new KnowledgeError(
			409,
			"This document is already being prepared for search. Wait for it to finish."
		);
	}
	ingestQueue.start(
		document._id,
		token,
		undefined,
		reader === undefined
			? { reread: true }
			: { reread: true, reader: reader?.model ?? null, readerLocal: reader?.local }
	);
	const current = await collections.knowledgeDocuments.findOne({ _id: document._id });
	return documentObject(current ?? document, null);
}

/** What a reader sees for a base whose embedding model is not in their catalogue. */
export function unavailableModelMessage(model: string): string {
	return `This knowledge base uses ${model}, which isn't available to you.`;
}

/** What a base built with an older embedding model says when it cannot be searched. */
export const OLD_MODEL_MESSAGE = "Prepared with an older search model. Reindex to search it.";

export async function search(
	storeId: string,
	caller: Caller,
	token: string,
	body: { query: string; max_num_results?: number; min_score?: number },
	/**
	 * Server-side filters a caller may ask for (never from a request body): a
	 * project's space leaves its past-chat transcripts out of the per-turn search (ADR 0139), and the
	 * past-chat tool keeps only them (`onlySourceRefPrefix`) minus the current chat (`excludeSourceRefPrefix`, an exact ref).
	 */
	opts?: { excludeSourceRefPrefix?: string | string[]; onlySourceRefPrefix?: string }
): Promise<{
	search_query: string;
	data: {
		document_id: string;
		chunk_id: string;
		ordinal: number;
		/**
		 * With hybrid search on, the Reciprocal Rank Fusion score (rank-based,
		 * comparable across bases, about 0.008 to 0.033); off, the cosine similarity.
		 */
		score: number;
		text: string;
		title: string | null;
		source_ref: string | null;
		/** Which list found it (hybrid search only): the vectors, the keywords, or both. */
		match?: Match;
	}[];
}> {
	const base = await reachableStore(storeId, caller);
	if (base.dimensions === null || !base.embeddingModel) {
		// Not an error: a base with nothing indexed has no vectors to compare.
		return { search_query: body.query, data: [] };
	}
	const limit = body.max_num_results ?? 8;
	// With hybrid on, `min_score` is a floor on the vector list's cosine
	// similarity; a keyword hit is a literal match and is not held to it.
	const floor = body.min_score ?? 0;
	const hybrid = hybridEnabled();
	const keywords = hybrid ? lexicalQuery(body.query) : null;
	const dims = base.dimensions;
	const fetchLimit = hybrid ? candidateCount(limit) : Math.min(limit * 3 + 10, 200);
	// The query embeds with the reader's token: the chat holds no other
	// credential, and a search charged to whoever asks is visible in the
	// ledger and cannot be a hidden cost on a shared base's owner.
	let literal: string | null = null;
	try {
		const [vector] = await embedChunks(token, base, [body.query], "query");
		// A provider that ignores `dimensions`, for a model that is not a known
		// MRL one, answers at its native width, which is not the base's
		// recorded one. Casting that to halfvec(dims) would die in Postgres
		// as a 500; say what is wrong and what to do instead.
		if (vector.length !== dims) {
			throw new KnowledgeError(
				400,
				`This base's embedding width (${dims}) does not match what its model "${base.embeddingModel}" returns (${vector.length}). Re-embed the base (reindex it) or pick an embedding model that honours the requested width.`
			);
		}
		literal = `[${vector.map((v) => (Number.isFinite(v) ? v : 0)).join(",")}]`;
		if (!INDEXED_DIMENSIONS.includes(dims as (typeof INDEXED_DIMENSIONS)[number])) {
			throw new KnowledgeError(400, `This base's vectors are ${dims} wide; no index covers that.`);
		}
	} catch (err) {
		const failure = await searchFailure(err, base, token);
		// A base whose embedding model this reader cannot use (or that was built
		// with an older one) still has its words: the reader may read the base, so
		// the keyword list answers for it, and each hit says so (`match`).
		if (keywords && failure instanceof KnowledgeError && failure.status === 409) {
			logger.debug({ base: base._id.toString() }, "knowledge_search_keyword_only");
		} else {
			throw failure;
		}
	}
	const hits = await withClient(async (client) => {
		const { ensureSchema } = await import("./db");
		await ensureSchema();
		const store = toUuid(base._id.toString());
		type Row = { chunk_id: string; document_id: string; ordinal: number; text: string };
		// Over-fetch past the caller's limit: hits whose document row is
		// gone are dropped below ("no row, no passage"), so asking for
		// exactly `limit` would return short pages — or nothing — while
		// orphans outrank live passages.
		const dense: (Row & { score: number })[] = literal
			? (
					await client.query(
						`SELECT c.id AS chunk_id, c.document_id AS document_id, c.ordinal, c.text,
							1 - (c.embedding::halfvec(${dims}) <=> ($3::vector)::halfvec(${dims})) AS score
						 FROM knowledge_chunks c
						 WHERE c.store_id = $1 AND c.dimensions = $2
						 ORDER BY c.embedding::halfvec(${dims}) <=> ($3::vector)::halfvec(${dims})
						 LIMIT $4`,
						[store, dims, literal, fetchLimit]
					)
				).rows
			: [];
		// Same store, same reader (the base was reached as them above), same
		// limit; the words are matched by the GIN index on `tsv`, ranked by cover
		// density (how many of the terms, and how close together).
		const lexical: Row[] = keywords
			? (
					await client.query(
						`SELECT c.id AS chunk_id, c.document_id AS document_id, c.ordinal, c.text
						 FROM knowledge_chunks c,
							(SELECT websearch_to_tsquery('simple', knowledge_fold($2)) AS q) AS query
						 WHERE c.store_id = $1 AND numnode(query.q) > 0 AND c.tsv @@ query.q
						 ORDER BY ts_rank_cd(c.tsv, query.q, 1) DESC, c.id
						 LIMIT $3`,
						[store, keywords, fetchLimit]
					)
				).rows
			: [];
		return { dense, lexical };
	});
	const titles = await collections.knowledgeDocuments
		.find({
			_id: {
				$in: [...new Set([...hits.dense, ...hits.lexical].map((h) => h.document_id))].map(
					(id) => new ObjectId(fromUuid(id))
				),
			},
		})
		.toArray();
	// The store hands uuids back; the documents are keyed by their Mongo
	// ids, which is the first 24 hex of that uuid.
	const byId = new Map(titles.map((row) => [row._id.toString(), row]));
	const excluded = [opts?.excludeSourceRefPrefix ?? []].flat();
	const visible = (hit: { document_id: string }) => {
		const document = byId.get(fromUuid(hit.document_id));
		return (
			document !== undefined &&
			!excluded.some((prefix) => document.sourceRef?.startsWith(prefix)) &&
			(!opts?.onlySourceRefPrefix || document.sourceRef?.startsWith(opts.onlySourceRefPrefix))
		);
	};
	// Orphans and filtered documents leave *before* fusion, so they cannot
	// take a rank from a live passage.
	const dense = hits.dense.filter((hit) => hit.score >= floor).filter(visible);
	const lexical = hits.lexical.filter(visible);
	const rows = new Map([...lexical, ...dense].map((hit) => [hit.chunk_id, hit]));
	const denseScore = new Map(dense.map((hit) => [hit.chunk_id, hit.score]));
	const ranked: { id: string; score: number; match?: Match }[] = hybrid
		? fuseRanked(
				dense.map((hit) => hit.chunk_id),
				lexical.map((hit) => hit.chunk_id)
			)
		: dense.map((hit) => ({ id: hit.chunk_id, score: hit.score }));
	if (hybrid) {
		// Ids, ranks and scores only: never the question or the passages.
		logger.debug(
			{
				base: base._id.toString(),
				dense: dense.length,
				keyword: lexical.length,
				top: ranked.slice(0, limit).map((r) => ({
					chunk: fromUuid(r.id),
					score: Number(r.score.toFixed(5)),
					match: r.match,
					cosine:
						denseScore.get(r.id) !== undefined ? Number(denseScore.get(r.id)?.toFixed(4)) : null,
				})),
			},
			"knowledge_search_hybrid"
		);
	}
	return {
		search_query: body.query,
		data: ranked.slice(0, limit).map((entry) => {
			const hit = rows.get(entry.id) as NonNullable<ReturnType<typeof rows.get>>;
			const documentId = fromUuid(hit.document_id);
			const document = byId.get(documentId);
			return {
				document_id: documentId,
				chunk_id: fromUuid(hit.chunk_id),
				ordinal: hit.ordinal,
				score: entry.score,
				text: hit.text,
				title: document?.title ?? null,
				source_ref: document?.sourceRef ?? null,
				...(entry.match ? { match: entry.match } : {}),
			};
		}),
	};
}

/**
 * What a failed query embedding means for the caller: the error to throw.
 * A base built with another embedding model than the deployment's now
 * uses may not be searchable at all (the old model can be gone, or
 * answer at another width). Say what to do rather than the raw error.
 */
async function searchFailure(err: unknown, base: VectorStore, token: string): Promise<unknown> {
	if (err instanceof GatewayCallFailed) {
		// A shared base's model the reader is not granted: say so, not the
		// gateway's refusal. The query is never embedded with the owner's
		// grant (no owner credential is held here), and the base is skipped.
		const mine = await embeddingModelsFor(token);
		if (mine && base.embeddingModel && !mine.includes(base.embeddingModel)) {
			return new KnowledgeError(409, unavailableModelMessage(base.embeddingModel));
		}
	}
	if (err instanceof GatewayCallFailed || (err instanceof KnowledgeError && err.status === 400)) {
		const current = (await readConfig()).embeddingModel;
		if (!base.embeddingChosen && current && base.embeddingModel !== current) {
			return new KnowledgeError(409, OLD_MODEL_MESSAGE);
		}
	}
	if (err instanceof GatewayCallFailed) {
		logger.warn({ err, base: base._id.toString() }, "knowledge_search_gateway_failed");
		return new KnowledgeError(502, "Search is unavailable right now. Try again.");
	}
	return err;
}

/**
 * The base a reindex acts on. A user may reindex only a base they own (the
 * share rules decide whether they even see it). An administrator, from
 * Admin → Knowledge, may reindex any base: that screen lists every user's
 * bases and moves them to the deployment's model, and the embeddings carry the
 * administrator's own token, so the ledger shows who paid. The caller's admin
 * right is checked by the route (`requireAdmin`), not here.
 */
export async function reindexTarget(
	storeId: string,
	caller: Caller,
	opts: { asAdmin?: boolean } = {}
): Promise<VectorStore> {
	if (!opts.asAdmin) {
		const base = await reachableStore(storeId, caller, "owner");
		if (!ownedBy(base.ownerId, caller)) {
			throw new KnowledgeError(403, "Only the owner can reindex a knowledge base.");
		}
		return base;
	}
	if (!/^[0-9a-f]{24}$/.test(storeId)) {
		throw new KnowledgeError(404, "No such knowledge base.");
	}
	const base = await collections.vectorStores.findOne({ _id: new ObjectId(storeId) });
	if (!base) throw new KnowledgeError(404, "No such knowledge base.");
	return base;
}

/** A reindex claim older than this is a crashed one, and may be taken over. */
const REINDEX_CLAIM_MS = 30 * 60 * 1000;

export async function reindex(
	storeId: string,
	caller: Caller,
	token: string,
	opts: { asAdmin?: boolean; embeddingModel?: string | null } = {}
): Promise<{ data: ReturnType<typeof documentObject>[] }> {
	const base = await reindexTarget(storeId, caller, opts);
	const config = await readConfig();
	// What the base moves to. An explicit model (`""` is the default) is the
	// owner's choice and is checked against what they may use; with none given,
	// a base the owner chose a model for keeps it (checked again: the grant may
	// have gone, and a base re-embedded with a model nobody can call would end
	// up empty), and any other follows the deployment's default, the one place
	// that moves a base along with it.
	let target: Awaited<ReturnType<typeof resolveChosenModel>>;
	if (opts.embeddingModel !== undefined) {
		target = await resolveChosenModel(opts.embeddingModel, token, config);
	} else if (base.embeddingChosen && base.embeddingModel) {
		const allowed = await embeddingModelsFor(token);
		if (!allowed?.includes(base.embeddingModel)) {
			throw new KnowledgeError(
				400,
				opts.asAdmin
					? `This knowledge base uses ${base.embeddingModel}, which its owner chose and you can't use. Its owner can reindex it.`
					: `This knowledge base uses ${base.embeddingModel}, which isn't available to you. Choose another search model.`
			);
		}
		target = {
			model: base.embeddingModel,
			chosen: true,
			passagePrefix: base.passagePrefix ?? "",
			queryPrefix: base.queryPrefix ?? "",
		};
	} else {
		target = await resolveChosenModel("", token, config);
	}
	if (!target.model) {
		throw new SearchModelMissingError("No search model is set up yet. Ask your administrator.");
	}

	// One reindex at a time per base: claimed atomically, so a second click (or
	// a retry after a proxy timeout) is refused rather than racing the first.
	const now = new Date();
	const claimed = await collections.vectorStores.updateOne(
		{
			_id: base._id,
			$or: [
				{ reindexingSince: { $exists: false } },
				{ reindexingSince: null },
				{ reindexingSince: { $lt: new Date(now.getTime() - REINDEX_CLAIM_MS) } },
			],
		},
		{ $set: { reindexingSince: now } }
	);
	if (claimed.modifiedCount === 0) {
		throw new KnowledgeError(
			409,
			"This knowledge base is already being reindexed. Wait for it to finish."
		);
	}
	const release = () =>
		collections.vectorStores.updateOne({ _id: base._id }, { $unset: { reindexingSince: "" } });

	let rows: KnowledgeDocument[];
	try {
		rows = await collections.knowledgeDocuments
			.find({
				storeId: base._id,
				$or: [{ text: { $exists: true, $type: "string" } }, { fileId: { $exists: true } }],
			})
			.toArray();
		// `dimensions: null` lets the first new vector set the width, so a model
		// of another width is accepted. The generation moves with it, so an
		// ingest already in flight for the old model drops its write.
		await collections.vectorStores.updateOne(
			{ _id: base._id },
			{
				$set: {
					embeddingModel: target.model,
					embeddingChosen: target.chosen,
					passagePrefix: target.passagePrefix,
					queryPrefix: target.queryPrefix,
					dimensions: null,
					updatedAt: new Date(),
				},
				$inc: { embeddingGeneration: 1 },
			}
		);
		// The old vectors go now. Searching filters by store and width only, so
		// leaving them would rank them against queries from the new model (same
		// width, different space) for as long as any document is still being
		// re-embedded, or for good if one fails. With `dimensions` null the base
		// searches as empty until the first new vector arrives.
		if (rows.length > 0) {
			await withClient(async (client) => {
				const { ensureSchema } = await import("./db");
				await ensureSchema();
				await client.query("DELETE FROM knowledge_chunks WHERE store_id = $1", [
					toUuid(base._id.toString()),
				]);
			});
		}
		await collections.knowledgeDocuments.updateMany(
			{ _id: { $in: rows.map((row) => row._id) } },
			{ $set: { status: "pending", error: "", indexedAt: null, updatedAt: new Date() } }
		);
	} catch (err) {
		await release();
		throw err;
	}

	// The work runs behind the response, on the same queue as an upload: a big
	// base no longer holds the request open past the proxy's timeout. The claim
	// is released when the last document settles.
	if (rows.length === 0) {
		await release();
	} else {
		let remaining = rows.length;
		for (const row of rows) {
			startIngest(row._id, token, async () => {
				remaining--;
				if (remaining === 0) await release();
			});
		}
	}
	return {
		data: rows.map((row) =>
			documentObject({ ...row, status: "pending", error: "", indexedAt: undefined } as never, null)
		),
	};
}

// -- shares -------------------------------------------------------------------

export async function listShares(
	storeId: string,
	caller: Caller
): Promise<{ data: { principal_kind: "user" | "group"; principal_id: string; role: string }[] }> {
	const base = await reachableStore(storeId, caller);
	if (!ownedBy(base.ownerId, caller)) {
		throw new KnowledgeError(404, "No such knowledge base.");
	}
	return {
		data: base.shares.map((share) => ({
			principal_kind: share.kind,
			principal_id: share.principal,
			role: share.role,
		})),
	};
}

export async function addShare(
	storeId: string,
	caller: Caller,
	body: {
		principal_kind: "user" | "group";
		principal_email?: string;
		group_name?: string;
	}
): Promise<void> {
	const base = await reachableStore(storeId, caller);
	if (!ownedBy(base.ownerId, caller)) {
		throw new KnowledgeError(403, "Only the owner can share a knowledge base.");
	}
	const principal =
		body.principal_kind === "user" ? body.principal_email?.trim() : body.group_name?.trim();
	if (!principal) throw new KnowledgeError(400, "A recipient is required.");
	if (body.principal_kind === "user") {
		// Resolved against the chat's own users, now — a share to nobody is
		// refused, not stored as a silent no-op.
		const user = await collections.users.findOne({ email: principal });
		if (!user) throw new KnowledgeError(404, `No such user: ${principal}`);
	}
	// One write, so that a share removed since `base` was read stays removed.
	const share = { kind: body.principal_kind, principal, role: "viewer" };
	await collections.vectorStores.updateOne({ _id: base._id }, [
		{
			$set: {
				shares: {
					$concatArrays: [
						{
							$filter: {
								input: "$shares",
								cond: {
									$not: [
										{
											$and: [
												{ $eq: ["$$this.kind", { $literal: share.kind }] },
												{ $eq: ["$$this.principal", { $literal: share.principal }] },
											],
										},
									],
								},
							},
						},
						[{ $literal: share }],
					],
				},
				updatedAt: new Date(),
			},
		},
	]);
}

/** Stop sharing with one recipient; the owner's. False when it was not shared with them. */
export async function removeShare(
	storeId: string,
	caller: Caller,
	share: { kind: "user" | "group"; principal: string }
): Promise<boolean> {
	const base = await reachableStore(storeId, caller, "owner");
	const result = await collections.vectorStores.updateOne(
		{ _id: base._id },
		{ $pull: { shares: { kind: share.kind, principal: share.principal } } }
	);
	return result.modifiedCount > 0;
}

export function newDocumentId(): string {
	return randomUUID();
}

/** The name the generation-side retrievers call. */
export { search as searchBase };
