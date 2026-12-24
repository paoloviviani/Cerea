/** What the `/api/v3/knowledge-bases` routes share: the gate, the refusals and the wire shapes. */
import { isHttpError, type RequestEvent } from "@sveltejs/kit";
import { DOCUMENT_STATUSES } from "#lib/api/v3/knowledge.ts";
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import { knowledgeEnabled } from "#lib/server/knowledgeEnabled.ts";
import { indexErrorForApi, indexErrorForUser } from "#lib/server/knowledge/indexError.ts";
import * as service from "#lib/server/knowledge/service.ts";
import { logger } from "#lib/server/logger.ts";
import { ApiProblem } from "./problem.ts";
import { isWebSession } from "./serialize/web.ts";

/**
 * As the old forwarder: off is a 404, and every call needs the user's gateway token, as who may
 * reach a base that is shared with a group is asked of the gateway.
 */
export function requireKnowledge({ locals }: RequestEvent): void {
	if (!knowledgeEnabled()) {
		throw new ApiProblem("not_found", "Knowledge bases are not turned on here.");
	}
	// Without a sign-in there is no user to own anything.
	if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
	if (!locals.token) {
		throw new ApiProblem(
			"unavailable",
			"Knowledge bases need access to the server's models, which this sign-in does not have. Sign in again on the web."
		);
	}
}

/** The token `requireKnowledge` found. */
export const tokenOf = (locals: App.Locals): string => locals.token as string;

const CODES: Record<number, ErrorCode> = {
	400: "invalid_request",
	401: "unauthenticated",
	403: "forbidden",
	404: "not_found",
	409: "conflict",
	413: "file_too_large",
	415: "unsupported_file_type",
	502: "upstream_error",
	503: "unavailable",
};

/**
 * The service's refusals carry sentences written for the user; anything else is the store failing,
 * answered without its message.
 */
export async function knowledge<T>(
	work: (caller: service.Caller) => Promise<T>,
	locals: App.Locals
) {
	try {
		return await work(await service.callerFrom(locals));
	} catch (err) {
		if (err instanceof ApiProblem || isHttpError(err)) throw err;
		if (err instanceof service.SearchModelMissingError) {
			throw new ApiProblem("unavailable", err.message);
		}
		if (err instanceof service.KnowledgeError) {
			throw new ApiProblem(CODES[err.status] ?? "internal", err.message);
		}
		logger.error({ err }, "knowledge handling failed");
		throw new ApiProblem("upstream_error", "The knowledge store could not be reached.");
	}
}

type Store = Awaited<ReturnType<typeof service.storeObject>>;
type Document = Awaited<ReturnType<typeof service.listDocuments>>["data"][number];

export function toKnowledgeBase(store: Store) {
	const { file_counts: counts, memory_of: project } = store;
	return {
		id: store.id,
		name: store.name,
		description: store.description,
		createdAt: new Date(store.created_at),
		documentCounts: {
			inProgress: counts.in_progress,
			completed: counts.completed,
			failed: counts.failed,
			total: counts.total,
		},
		embeddingModelId: store.embedding_model || null,
		embeddingModelChosen: store.embedding_chosen,
		dimensions: store.dimensions,
		documentReaderId: store.reader_model,
		stale: store.stale,
		owned: store.owned,
		role: store.role as "owner" | "viewer",
		project: project ? { id: project.project_id, name: project.project_name } : null,
	};
}

/** Why it failed is told to an app in Cerea's own words only, to the web interface as stored. */
export function toKnowledgeDocument(locals: App.Locals, document: Document) {
	return {
		id: document.id,
		createdAt: new Date(document.created_at),
		status: document.status as (typeof DOCUMENT_STATUSES)[number],
		title: document.title,
		filename: document.filename,
		hasFile: document.file_id !== null,
		sourceRef: document.source_ref,
		chunkCount: document.chunk_count,
		error: isWebSession(locals)
			? indexErrorForUser(document.error)
			: indexErrorForApi(document.error, document.filename),
		documentReaderId: document.reader_model,
		readerFallback: document.reader_fallback,
	};
}

/** One document of a base the caller may reach. */
export async function documentOf(storeId: string, documentId: string, caller: service.Caller) {
	const { data } = await service.listDocuments(storeId, caller);
	const found = data.find((document) => document.id === documentId);
	if (!found) throw new ApiProblem("not_found", "No such document.");
	return found;
}
