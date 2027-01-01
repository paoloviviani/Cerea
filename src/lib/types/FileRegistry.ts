import type { MessageFile } from "./Message";
import type { ObjectId } from "mongodb";

import type { OwnerKey } from "./OwnerKey.ts";

/**
 * The file registry and the transfer tickets (ADR 0152, step 1).
 *
 * The registry, not the blob store, holds the references to bytes: a blob is
 * named `<owner>-<sha256>` (`blobs/contentAddressed.ts`) and a registry version
 * names it by that pair, so deleting a version releases the blob and one
 * mark-and-sweep over the registry collects the orphans.
 */

/** Where a registry entry lives. Step 1 has one scope kind; conversation and project come with step 3. */
export type FileScope = { kind: "agentSession"; deviceId: string; sessionId: string };

/** The key the unique index and every lookup use for a scope, so one index serves every kind. */
export function scopeKey(scope: FileScope): string {
	return `agent:${scope.deviceId}:${scope.sessionId}`;
}

/**
 * `fileScopeUsage`: what a scope has copied so far, for the caller's caps (ADR 0150). A counter,
 * not a count of live versions, so deleting a copy does not hand the budget back.
 */
export interface FileScopeUsage {
	_id: ObjectId;
	userId: OwnerKey;
	scope: FileScope;
	scopeKey: string;
	copies: number;
	bytes: number;
	updatedAt: Date;
	/** An agent session's agent, as the 7-day sweep last saw it listed. */
	backend?: string;
}

/**
 * `agentScopeMissing`: the clock of the 7-day sweep (ADR 0150 item 3), one small row per agent
 * session whose copies are being watched. Kept apart from `fileScopeUsage` because the sweep must
 * cover every session that holds copies, with or without a usage counter.
 */
export interface AgentScopeMissing {
	_id: ObjectId;
	userId: OwnerKey;
	scope: FileScope;
	scopeKey: string;
	/** When the machine's `session.list` was first found not to hold the session; the row is deleted when it is listed again. */
	missingSince: Date;
}

export type FileAuthor = "assistant" | "agent" | "user";

/** One revision of a file's bytes. Oldest first in `RegisteredFile.versions`. */
export interface FileVersion {
	/** Computed by Cerea while it stored the bytes; never a client's claim. */
	sha256: string;
	size: number;
	/**
	 * Derived by Cerea from the path's extension and the bytes (`transfer/mime.ts`), from an
	 * allowlist; never a sender's claim. Still only a label: it is NOT trusted for rendering. Any
	 * place that shows a registered file decides how itself (sandboxed frame, download), whatever
	 * this says.
	 */
	mime: string;
	author: FileAuthor;
	/** The assistant turn the version belongs to (ADR 0135's one-version-per-turn rule), when it has one. */
	turn?: string;
	at: Date;
	/**
	 * Provenance of this version (not of the entry): the machine's revision (`dev:ino:size:mtime`)
	 * of the file when it was read, for a machine copy.
	 */
	revision?: string;
	/** The revision the agent showed (`show_user`) when this version was made for it. */
	shownRevision?: string;
	/** The `show_user` call this version was made for. */
	callId?: string;
	/**
	 * Every `show_user` call this version stands for (bounded): the one it was made for, those it
	 * was shown again for with the same bytes, and those of a version of the same turn it replaced.
	 */
	callIds?: string[];
	/**
	 * A multi-file version (an HTML page and what it loads): the files beside the main one, by
	 * relative path. `sha256` / `size` stay the main file's. Every digest here is a reference to a
	 * content-addressed blob of the owner, exactly like `sha256`: release, sweep, merge and the
	 * digest index count them. Validated by `validateManifest` (see `FileRegistry` limits below).
	 */
	files?: FileManifestEntry[];
}

/** One file of a multi-file version. */
export interface FileManifestEntry {
	/** "/"-separated, relative, no `.` or `..` segments. */
	relPath: string;
	sha256: string;
	size: number;
}

/** A page's manifest: at most this many files and this many bytes in all. */
export const MANIFEST_MAX_FILES = 64;
export const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;

/** Where a file came from. */
export type FileProvenance =
	| {
			/** Copied from a computer: the path is workspace-relative on that machine. */
			kind: "machine";
			deviceId: string;
			sessionId: string;
			workspaceId: string;
			path: string;
			/** The revision the agent showed (`show_user`), when that is what the copy was made for. */
			shownRevision?: string;
	  }
	| { kind: "upload" };

/** `fileRegistry`: one row per owner, scope and path. */
export interface RegisteredFile {
	_id: ObjectId;
	/** The owner. Blobs are never shared between owners. */
	userId: OwnerKey;
	scope: FileScope;
	scopeKey: string;
	/** The file's path inside its scope (workspace-relative for an agent session), "/"-separated. */
	path: string;
	provenance: FileProvenance;
	versions: FileVersion[];
	createdAt: Date;
	updatedAt: Date;
}

export type TransferDirection = "upload" | "download";

export type StagedUploadStatus = "open" | "complete" | "failed";

/**
 * `transferTickets`: a ticket is short-lived, single-purpose and single-use. Only the hash of its
 * secret is stored. For an upload the row also holds the staged upload's state (a resumable
 * upload needs a place every replica can reach before the blob is complete), and its id is the
 * upload's id.
 */
export interface TransferTicket {
	_id: ObjectId;
	/** sha256 of the secret, hex. The secret is never stored and never logged. */
	tokenHash: string;
	userId: OwnerKey;
	direction: TransferDirection;
	/** The machine the ticket was minted for, when one is involved. */
	deviceId?: string;
	sessionId?: string;
	/** The largest transfer the ticket allows, in bytes. */
	maxSize: number;
	/** Download only: the blob the ticket reads, bound by its digest and size. */
	sha256?: string;
	size?: number;
	mime?: string;
	createdAt: Date;
	expiresAt: Date;
	/** Set when the transfer completed (an upload's last byte stored, a download's last byte sent). */
	consumedAt?: Date;
	upload?: {
		/** Declared by the client in the creation request. */
		size: number;
		/** Bytes staged so far. */
		offset: number;
		status: StagedUploadStatus;
		/** A hash the client announced; checked against what Cerea computed, never trusted. */
		claimedSha256?: string;
		/** Set at completion: what Cerea computed over the bytes it stored. */
		sha256?: string;
		/** Why the bytes were refused, so that every finalizer answers the same. */
		failure?: "digest" | "size";
	};
	/** Set on a user's own upload (`uploads/userUploads.ts`): no ticket secret was given out. */
	userUpload?: UserUpload;
}

export interface UserUpload {
	name: string;
	/** What the client said the file is; `mime` is what its bytes are. */
	declaredType: string;
	/** `Upload-Metadata` as sent, which tus gives back. */
	metadata: string;
	/** The app sign-in that made it: the upload ends with it. */
	appSignInId?: string;
	/** A waiting message holds it (ADR 0172): it does not expire or make room meanwhile. */
	keptFor?: string;
	/** Uploads of one message, as the web names them. */
	batch?: string;
	/** When it, or one of its batch, was made or last took bytes. */
	activeAt?: Date;
	/**
	 * `code_output`: a file a code run made, of any type, taken only by a code run. `recording`:
	 * audio or video to transcribe, which no message takes. Absent: for a message.
	 */
	purpose?: "code_output" | "recording" | "knowledge";
	/** Set once the finished bytes passed the checks. */
	mime?: string;
	/** The request checking the finished bytes, so that only one does. */
	checkingAt?: Date;
	checkingBy?: string;
	error?: { code: "unsupported_file_type" | "file_too_large" | "internal"; detail: string };
	/** The one message the upload went to. `file` is set once it has become that message's file. */
	claim?: {
		/** The chat message's id; for a coding-agent session, its own id and the message's. */
		messageId: string;
		/** The conversation; for a coding-agent session, the computer. */
		conversationId: ObjectId;
		/** The call turning it into the file. */
		token: string;
		/** The calls that use the claim. It is given up when the last of them gives it back. */
		holders: string[];
		/** Last sign of life. Unconfirmed, the claim lapses two minutes after it. */
		at: Date;
		file?: MessageFile;
		/** Set once the message is stored: the upload is used for good. */
		sentAt?: Date;
	};
}

/** `transferChunks`: the staged bytes of an open upload, copied into the blob store at completion. */
export interface TransferChunk {
	_id: ObjectId;
	uploadId: ObjectId;
	userId: OwnerKey;
	/** Offset of the first byte in the upload. */
	start: number;
	data: import("mongodb").Binary;
	expiresAt: Date;
}
