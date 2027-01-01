import type { WithheldByPrivacy } from "./Message";
import type { ObjectId } from "mongodb";
import type { Conversation } from "./Conversation";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/**
 * One deliverable an `execute_code` tool run surfaced as output, persisted
 * per-user for the retention period (`fileRetentionDays`; ADR 0073's 2026-09-16 amendment) so a download card
 * survives a reload and works from another device — the same trust model as
 * a message attachment, not a new one.
 *
 * Bytes live in the blob store's `codeOutputs` bucket (`collections.blobStore`),
 * keyed by `gridFsId`; this row is the access-checked index over them (by
 * conversation + content hash, for dedup and lookup) and what its age is read from.
 * Deleting a conversation deletes its rows and bytes together
 * (`deleteConversationDeliverables`); the retention sweep is the
 * backstop for conversations that are never deleted.
 */
export interface CodeExecutionOutput {
	_id: ObjectId;
	conversationId: Conversation["_id"];
	/** Absent for a session-only (sessionId-based) chat, like other per-user rows. */
	userId?: OwnerKey;
	/** SHA-256 of the raw bytes, computed server-side — never trusted from the client. */
	sha256: string;
	name: string;
	mime: string;
	size: number;
	/** Id of the blob in the `codeOutputs` bucket carrying the bytes (the name predates the blob store). */
	gridFsId: ObjectId;
	/**
	 * Set when a tool made this file from another one of the conversation (a
	 * `doc_edit` result): the source's content hash and name. The source is
	 * never changed; this is the link between the two versions.
	 */
	derivedFromSha256?: string;
	derivedFromName?: string;
	/**
	 * Its number among the versions of its name (the attachment of that name,
	 * numbered at upload, comes first), fixed when the row is made so that
	 * expiring older rows never renumbers it. Absent on rows from before it
	 * was stored: `numberedRows` fills it in.
	 */
	version?: number;
	/** The tool that made it ("doc_edit", "doc_create"...); absent for a sandbox run's file. */
	tool?: string;
	/** An MCP App page (`tool: "mcp_app"`): the connector's key and the `ui://` address it was read from. */
	appConnector?: string;
	appUri?: string;
	/** One line on what it is, for the version list ("replace_text x2; from version 1"). */
	summary?: string;
	/**
	 * A version the Office editor saved (`tool: "office_editor"`): the editing session it came from
	 * (the editor's document key), a digest of the file's content that ignores what changes on every
	 * save (dates, revision), so "nothing new since the last save" is told by content, and the
	 * version the session was opened on.
	 */
	editorSession?: string;
	/** The unsent typing of an editor a turn lock closed: listed, never the newest or the current version. */
	sideVersion?: boolean;
	/** The name a user gave a snapshot when saving it ("Save a version"), or the event that made it. */
	snapshotLabel?: string;
	contentDigest?: string;
	basedOnVersion?: number;
	/**
	 * Set when the editing session was opened before a newer version existed that it does not
	 * contain (the assistant wrote one while the editor was open): that version's content hash and
	 * number. Both versions are kept; this one is the newest.
	 */
	supersededSha256?: string;
	supersededVersion?: number;
	/** A PDF viewer save: the browser's name for it, so a retry finds this version again. */
	saveKey?: string;
	/**
	 * The saves of an app (`/api/v3`) that ended on this version, by the id the app gave each, with
	 * the hash of what it uploaded: a repeat finds its answer instead of making a version.
	 */
	appSaves?: Array<{
		key: string;
		upload: string;
		/** The bytes were the file's already: no version was made. */
		unchanged?: true;
		/** What the save was answered with; absent when it stopped before knowing. */
		supersededVersionId?: string | null;
	}>;
	/** An earlier version of this name, or this one, is one an app saved (`APP_SAVED_NAME`). */
	appSavedName?: true;
	/** The model was told it has no tool to read this save (`pendingPdfEditsNote`). */
	modelToldUnreadable?: boolean;
	/** The assistant has read this version; a user's save the assistant has not read is news to it. */
	modelSeen?: boolean;
	/**
	 * Set when an older version was made the current one again (a restore):
	 * the file is keyed by content, so the row is not copied, it is marked.
	 * The current version of a name is the row with the latest `latestAt ?? createdAt`.
	 * Typed nullable as well as optional, because the retention sweep's filter
	 * matches a missing one with `null` (in Mongo the two are the same match).
	 */
	latestAt?: Date | null;
	/**
	 * The assistant messages that produced this content (a document tool's, or the run's that
	 * a run-files record named). A conversation is a tree of messages: a version counts only on
	 * the branch of one of these. Absent on rows from before it was stored, and on files no
	 * message is known for: those count on every branch.
	 */
	messageIds?: string[];
	/**
	 * The assistant message whose write made this version of its name. A further write of that
	 * same message to the name updates this row instead of adding a version (ADR 0135
	 * decision 3, `execution/turnRows.ts`). Absent on rows from before the rule, and on rows
	 * made by a message that does not follow it.
	 */
	turnMessageId?: string;
	/**
	 * The hashes this version had earlier in its turn, before the turn's last write: a card of
	 * the turn that names one of them still opens this version, the turn's final state.
	 */
	earlierShas?: string[];
	/**
	 * Set when a privacy rule of the gateway refused to let the document reader read this
	 * file (`doc_extract`): the same withholding an upload gets (`MessageFile.withheld`).
	 * `downloadDeliverable`, `openDeliverable` and the share route refuse it.
	 */
	withheld?: WithheldByPrivacy;
	createdAt: Date;
}
