import type { OwnerKey } from "./OwnerKey.ts";
import type { ObjectId } from "mongodb";
import type { Timestamps } from "./Timestamps";

/**
 * A group of conversations that share standing context.
 *
 * Projects live here and not in the gateway, and the split is deliberate
 * (ADR 0062): a project is a way of organising *conversations*, and
 * conversations are this application's, in its own database. The knowledge
 * pipeline moved in here with ADR 0070 as well — bases, documents, vectors —
 * so a project names them the same way everything else in the chat does, by
 * this application's own store id rather than a copy of somebody else's.
 *
 * ## Sharing without an admin surface
 *
 * A project may be shared with a person by email address or with a group by
 * name, and access is decided **against the viewer's own identity**: their
 * email, and the groups `GET /v1/billing/groups` reports for them. Nothing
 * here asks the gateway "who is in group X" — there is no such route under a
 * bearer token, and adding one would mean a chat client could enumerate a
 * deployment's directory. Reading the answer from the viewer's own token is
 * both sufficient and unprivileged.
 *
 * What that costs, stated because it will otherwise be mistaken for a bug: a
 * share names a principal that may not exist. A typo'd address is
 * indistinguishable from a colleague who has not signed in yet, and both look
 * the same until somebody with that address opens the project. The owner sees
 * the list of shares they wrote, never a list of people it resolved to.
 *
 * ## Sharing a project does not share its knowledge bases
 *
 * Retrieval re-checks the *viewer's* access to every attached base on every
 * turn. Somebody a project is shared with sees
 * passages only from bases they could already read, and the project page says
 * so. That is what stops a project being a way to publish a document without
 * sharing the document.
 */
/** The longest a project's instructions may be. */
export const PROJECT_INSTRUCTIONS_MAX_CHARS = 20_000;

export interface Project extends Timestamps {
	_id: ObjectId;

	/** The owner. Only they may edit, share or delete it. */
	userId: OwnerKey;

	name: string;
	description?: string;

	/**
	 * Standing context, prepended to the system prompt of every conversation in
	 * the project. Text only.
	 */
	instructions: string;

	/** The linked knowledge bases ("Linked knowledge bases" in the UI): ids of bases owned
	 * elsewhere. Names, not copies: each base is its own thing, with its own owner and
	 * its own lifecycle; linking shares nothing. */
	knowledgeBaseIds: string[];

	/**
	 * The project's own searchable space, "Project files" in the UI (ADR 0137):
	 * the files members add and, while `indexPastChats` is on, the project's past
	 * conversations. Created on demand by the server the first time something is
	 * written to it (`ensureProjectSpace`), owned by the project's owner and read
	 * and written as them for every member. The field kept the name it had when
	 * the base held only past chats ("memory base"). Separate from
	 * `knowledgeBaseIds` because it is written by this application and the
	 * project's members rather than by a base's owner, and because turning past
	 * chats off stops those transcripts being searched without touching the files
	 * or detaching a base somebody linked by hand.
	 */
	memoryBaseId?: string;

	/**
	 * Whether finished exchanges are indexed for retrieval in later
	 * conversations of the same project. Off by default: it copies what was
	 * said into a searchable store, and that is a decision worth making rather
	 * than discovering.
	 */
	indexPastChats: boolean;

	/**
	 * The embedding model the owner chose for the past-chats base when creating
	 * the project, used when the base is first made. Absent: the deployment's
	 * default. Once the base exists its own model is the truth.
	 */
	pastChatsEmbeddingModel?: string;

	/** How many passages retrieval may put in front of the model per turn. */
	retrievalLimit: number;

	/**
	 * Web search for new chats in this project. `undefined` means the project
	 * leaves it unset and new chats fall back to the app default
	 * (`Settings.webSearchEnabled`, off when absent). Part of the settled
	 * precedence chain: per-chat state > project defaults > app settings >
	 * off. Settings hold *defaults*, a chat holds *per-chat state*.
	 */
	defaultWebSearch?: boolean;

	/**
	 * Retired (ADR 0104): a project's connector defaults seeded the per-chat
	 * selection, which no longer exists. Old rows may still hold the field; it is
	 * never read, and nothing writes it.
	 */
	defaultMcpConnectorIds?: string[];

	shares: ProjectShare[];
}

export type ProjectShare =
	| { kind: "user"; email: string; createdAt: Date }
	| { kind: "group"; name: string; createdAt: Date };

/** The state of the project's search index (its space: files and past chats), for its settings page. */
export interface PastChatsIndex {
	state: "none" | "indexing" | "indexed" | "failed";
	indexed: number;
	indexing: number;
	failed: number;
	/** The friendly reason for the first failure, when there is one. */
	error: string | null;
	/** The embedding model the index is built with. */
	embeddingModel: string | null;
	/** The owner chose it, rather than it following the deployment's default. */
	embeddingChosen: boolean;
	/** The embedding models this viewer may choose among. */
	models: string[];
	/** The deployment's default embedding model, if one is set. */
	defaultModel: string | null;
}

/** What the client is given. `_id` as a string, and no other shape change. */
export interface ProjectView {
	id: string;
	name: string;
	description: string;
	instructions: string;
	knowledgeBaseIds: string[];
	indexPastChats: boolean;
	/** Whether the project's own space exists — what the delete confirmation names as going with it. */
	hasMemory: boolean;
	retrievalLimit: number;
	/** Web-search default for new chats here; `undefined` means "use the app default". */
	defaultWebSearch?: boolean;
	/** Whether the viewer owns it. Editing, sharing and deleting need this. */
	owned: boolean;
	shares: { kind: "user" | "group"; principal: string }[];
	/** The viewer's own chats in the project. */
	conversationCount: number;
	/** Other members' chats in it: a number only, never titles. */
	othersCount: number;
	updatedAt: string;
}
