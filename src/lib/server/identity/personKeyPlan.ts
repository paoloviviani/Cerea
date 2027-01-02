/**
 * What the person-key re-key rewrites (ADR 0161 decision 3): for every entry of
 * `USER_KEYED_COLLECTIONS`, the field(s) that hold a user key and what to do when a rewrite hits a
 * unique index.
 *
 * Kept beside the registry's rules rather than inside the 1,200 lines of it, and tied to it by the
 * guard spec: every registry entry must be here (with its fields, or `none` and the reason), so a
 * collection added to the registry without saying how it is re-keyed fails a test.
 *
 * `type` is what the field holds *today*: an `ObjectId` (Cerea's `users._id`), or its hex string
 * (the two places that always stored a string).
 *
 * `collision` is the registry's merge rule for the collection, applied to one pair of rows, the
 * old-key row playing the stray and the new-key row the target (ADR 0161 decision 3):
 * - `keep-target`: `reassign-unique-keep-target` and `keep-target-delete-stray`; the old-key row is dropped.
 * - `delete-stray`: `delete-stray`; the old-key row is dropped (`onDrop` runs first, for a credential held at the IdP).
 * - `rename`: `reassign-unique-rename`; the old-key row is renamed until unique, then re-keyed.
 * - `fold-versions`: `fileRegistry`; the old-key entry's versions are folded into the new-key entry's
 *   (`foldVersions`, as `mergeFileRegistry` does) and the old-key entry is dropped.
 * - `renumber-slot`: `cloudEnvironments`, see below.
 * - `none`: no unique index includes the field; an E11000 here is a bug, and fails the run.
 *
 * **One deliberate departure from the registry:** `cloudEnvironments` has `delete-stray`, which on a
 * merge removes the stray's environment *and its container*. As a collision of this re-key it would
 * remove the one that holds the person's work, to keep one created seconds ago in the window. The
 * old-key environment is renumbered to a free slot instead, and nothing is destroyed.
 */
import type { Document } from "mongodb";

export type CollisionRule =
	"keep-target" | "delete-stray" | "rename" | "fold-versions" | "renumber-slot" | "none";

export interface RekeyTarget {
	/** `<collection>:<field with / for .>`: the key of its progress entry. */
	id: string;
	collection: string;
	/** The field, as a dot path. */
	field: string;
	type: "objectId" | "hexString";
	collision: CollisionRule;
	/** `rename` only: the `$set` that gives the row a new name, `attempt` counting from 1. */
	rename?: (row: Document, attempt: number) => Document;
	/** The collection is keyed by the user in its `_id` (`scheduleCounts`): upsert the new row, then delete the old. */
	idKeyed?: boolean;
	/** The key is `metadata.owner` of a stored file, reached through the blob store. */
	blob?: boolean;
	/**
	 * The content-addressed blobs (ADR 0152): the owner is in the file name `<owner>-<sha256>`, in
	 * `metadata.cas.owner`, and while in flight in `metadata.casPending` (`metadata.casDeleting.owner`
	 * for a claimed one). `field` names `metadata.cas.owner`; a name collision drops the old copy.
	 */
	cas?: boolean;
	/** The rows are dropped, not re-keyed (a ticket and its chunks live minutes): those of a mapped user are deleted. */
	drop?: boolean;
	/** `delete-stray` only: what to do with a row about to be dropped. */
	onDrop?: "revoke-grant";
}

function target(
	collection: string,
	field: string,
	collision: CollisionRule = "none",
	extra: Partial<RekeyTarget> = {}
): RekeyTarget {
	return {
		id: `${collection}:${field.replace(/\./g, "/")}`,
		collection,
		field,
		type: "objectId",
		collision,
		...extra,
	};
}

const mergedName = (base: string, attempt: number) =>
	attempt === 1 ? `${base} (merged)` : `${base} (merged ${attempt})`;

/**
 * By registry entry name. An array is the fields to rewrite, in order; a string is why there are
 * none. The order of the *keys* is the order the migration runs in, and it matters in one place:
 * `schedules` before `scheduleCounts`, which is re-seeded from them.
 */
export const PERSON_KEY_PLAN: Record<string, RekeyTarget[] | string> = {
	"bucket:conversationFiles": "tagged by conversation id, which a re-key never changes",
	"bucket:knowledgeBlobs": [
		target("bucket:knowledgeBlobs", "metadata.owner", "none", { type: "hexString", blob: true }),
	],
	"bucket:toolRunFiles": "tagged by tool run id",
	"bucket:codeAttachmentKeys": "keyed by device id and session id, never by user",
	conversations: [target("conversations", "userId")],
	projectMemories: [target("projectMemories", "authorUserId")],
	toolRuns: [target("toolRuns", "userId")],
	projectDocuments: [target("projectDocuments", "addedByUserId")],
	agentSessionChats: [target("agentSessionChats", "userId", "keep-target")],
	agentSessionRemovals: [target("agentSessionRemovals", "userId", "keep-target")],
	// ADR 0152's file registry and transfer collections.
	fileRegistry: [
		// The content-addressed blobs first: the transfer sweep deletes a blob that no registry row of
		// its owner names, so the blobs must carry the person key by the time the rows do (and the
		// sweep pauses while the re-key runs, `sweepTransfer`). The key written is the person key as
		// a string, which is what the retyped `contentFilename`/`findContentBlob` read.
		target("fileRegistry", "metadata.cas.owner", "none", {
			id: "bucket:contentBlobs",
			type: "hexString",
			cas: true,
		}),
		// Unique on {userId, scopeKey, path}: a collision folds the two entries' versions together.
		target("fileRegistry", "userId", "fold-versions"),
	],
	// A usage counter, unique on {userId, scopeKey}: rebuilt by use, so a collision drops the old one.
	fileScopeUsage: [target("fileScopeUsage", "userId", "delete-stray")],
	// The 7-day sweep's clock for agent sessions gone from their computer, unique on {userId, scopeKey}:
	// rebuilt by the sweep, so a collision drops the old one.
	agentScopeMissing: [target("agentScopeMissing", "userId", "delete-stray")],
	// Minutes-long transfer tickets and their staged chunks. A download ticket finds its blob by the
	// ticket's owner, so a re-keyed ticket would point at the wrong blob while the blobs move:
	// the rows of a mapped user are dropped, and the person asks again.
	transferTickets: [target("transferTickets", "userId", "none", { drop: true })],
	transferChunks: [target("transferChunks", "userId", "none", { drop: true })],
	chatWakes: [target("chatWakes", "userId")],
	waitingMessages: [target("waitingMessages", "userId")],
	backgroundTasks: [target("backgroundTasks", "userId")],
	subChatRuns: [target("subChatRuns", "userId")],
	projects: [target("projects", "userId")],
	knowledgeDocuments: [
		target("knowledgeDocuments", "projectFile.addedByUserId"),
		target("knowledgeDocuments", "assistantAdded.userId"),
	],
	vectorStores: [target("vectorStores", "ownerId")],
	customModels: [
		target("customModels", "userId", "rename", {
			rename: (row, attempt) => {
				const name = mergedName(String(row.name), attempt);
				return { name, nameKey: name.toLowerCase() };
			},
		}),
	],
	skills: [
		target("skills", "userId", "rename", {
			rename: (row, attempt) => ({ name: mergedName(String(row.name), attempt) }),
		}),
	],
	memories: [target("memories", "userId")],
	mcpConnectors: [target("mcpConnectors", "userId")],
	connectorSwitches: [target("connectorSwitches", "userId", "keep-target")],
	codeSessionConnectors: [target("codeSessionConnectors", "userId", "keep-target")],
	codeReviewMarks: [target("codeReviewMarks", "userId", "keep-target")],
	codeRunTokens: [target("codeRunTokens", "userId")],
	codeMessageOrigins: [target("codeMessageOrigins", "userId", "keep-target")],
	codeApprovals: [target("codeApprovals", "userId", "keep-target")],
	mcpTokens: [target("mcpTokens", "userId", "keep-target")],
	codeDevices: [target("codeDevices", "userId", "keep-target")],
	cloudEnvironments: [target("cloudEnvironments", "userId", "renumber-slot")],
	cloudEnvTokens: [target("cloudEnvTokens", "userId")],
	codeAudit: [target("codeAudit", "userId")],
	codeAppPairings: [target("codeAppPairings", "userId", "delete-stray")],
	codePairingCodes: [target("codePairingCodes", "userId")],
	codeRelayTickets: [
		target("codeRelayTickets", "userId"),
		target("codeRelayTickets", "approvedBy"),
	],
	codeRelayLedger: [target("codeRelayLedger", "userId")],
	codeRelayEvents: [target("codeRelayEvents", "userId")],
	schedules: [target("schedules", "userId")],
	scheduleCounts: [target("scheduleCounts", "_id", "none", { idKeyed: true })],
	scheduleGrants: [target("scheduleGrants", "userId", "delete-stray", { onDrop: "revoke-grant" })],
	pushSubscriptions: [target("pushSubscriptions", "userId")],
	agentReviewLog: [target("agentReviewLog", "userId")],
	agentReviewUserSettings: [target("agentReviewUserSettings", "userId", "keep-target")],
	scheduleRuns: [target("scheduleRuns", "userId")],
	scheduleStepRestores: [target("scheduleStepRestores", "userId", "keep-target")],
	codeExecutionOutputs: [target("codeExecutionOutputs", "userId")],
	sharedArtifacts: [target("sharedArtifacts", "ownerId")],
	settings: [target("settings", "userId", "keep-target")],
	sessions: [target("sessions", "userId")],
	generations: [target("generations", "userId")],
	generationEvents: "keyed by conversation id; carries no user",
	turnStates: [target("turnStates", "userId")],
	liveDocuments: [target("liveDocuments", "userId")],
	codeRunFiles: "keyed by conversation id; carries no user",
	artifactEdits: "keyed by conversation id; carries no user",
	artifactEditors: "keyed by conversation id; carries no user",
	// Unique on {conversationId, userId, url}. The registry's merge is a plain move (a latent
	// E11000 there); a cache row is not content, so a collision keeps the new-key row.
	webFetchCache: [target("webFetchCache", "userId", "keep-target")],
	// The registry calls these conversation-keyed, but the rows also name the user (the identity a
	// resume or the inbox acts as), so the user key in them is rewritten too.
	mcpElicitations: [target("mcpElicitations", "userId")],
	parkedCalls: [target("parkedCalls", "userId")],
	subAgentRuns: [target("subAgentRuns", "userId")],
	nestedAgentCalls: "keyed by conversation id; carries no user",
	subAgentTranscripts: "keyed by conversation id; carries no user",
	messageSendClaims: "keyed by conversation id; carries no user",
	abortedGenerations: "keyed by conversation id; carries no user",
	// `userId` is an ObjectId or an anonymous session's id string; only the ObjectIds are rewritten.
	messageEvents: [target("messageEvents", "userId")],
	appSignInRequests: [target("appSignInRequests", "userId")],
	appSignIns: [target("appSignIns", "userId")],
	mcpOauthPending: [target("mcpOauthPending", "userId")],
	localConnectorOauth: [target("localConnectorOauth", "userId")],
	// A stringified user id (or an anonymous session id, which no user maps to and is left alone).
	withheldDownloadTokens: [
		target("withheldDownloadTokens", "owner", "none", { type: "hexString" }),
	],
	// The retired collections (`RETIRED_COLLECTIONS`), read by raw name.
	assistants: [target("assistants", "createdById")],
	reports: [target("reports", "createdBy")],
	sharedConversations: [target("sharedConversations", "userId")],
};

/** Every target, in the order the migration runs them. */
export function personKeyTargets(): RekeyTarget[] {
	return Object.values(PERSON_KEY_PLAN).flatMap((entry) => (Array.isArray(entry) ? entry : []));
}
