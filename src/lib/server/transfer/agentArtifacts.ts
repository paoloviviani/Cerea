/**
 * Agent artifacts: the copy in Cerea of a file an agent showed with `show_user` (ADR 0150 item 3,
 * built on the file engine of ADR 0152).
 *
 * The copy is made when the user first opens the card or the panel, never when the agent shows the
 * file. This module is the policy around `copyFromMachine`: which files are copied and how big,
 * the per-session caps, which files of a page go with it, one version per turn, and what a version
 * says about itself. The bytes, the registry and the ticket stay the engine's.
 */
import { createHash } from "node:crypto";
import type { ObjectId } from "mongodb";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { collections } from "#lib/server/database.ts";
import { CAS_BUCKET, putContentBlob } from "#lib/server/blobs/contentAddressed.ts";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { logger } from "#lib/server/logger.ts";
import { findOwnedBlob } from "./blobRefs";
import { OpError } from "#lib/types/machineProtocol.ts";
import type { HistoryPage, Part, SyncResult } from "#lib/types/machineProtocol.ts";
import { isSessionAlreadyGone } from "#lib/server/code/sessionRemoval.ts";
import { normalizePresented } from "#lib/utils/presentedFile.ts";
import type {
	FileManifestEntry,
	FileScope,
	FileVersion,
	RegisteredFile,
} from "#lib/types/FileRegistry.ts";
import { MANIFEST_MAX_BYTES, MANIFEST_MAX_FILES } from "#lib/types/FileRegistry.ts";
import { isSecretPath } from "#lib/utils/pageBundle.ts";
import {
	AGENT_COPY_DOCUMENT_MAX,
	AGENT_COPY_IMAGE_MAX,
	AGENT_COPY_MAX_BYTES,
	AGENT_COPY_MAX_COPIES,
	AGENT_COPY_TEXT_MAX,
	agentEditKindOf,
	hasMixedLineEndings,
	copyCapOf,
	callIdsOf,
	copyClassOf,
	isPageKind,
	isPresentedKind,
} from "#lib/utils/agentCopy.ts";
import {
	copyFromMachine,
	copyToMachine,
	pushFromMachine,
	realGate,
	type CopyFromMachineInput,
	type TransferGate,
	type TransferLink,
} from "./agentFiles";
import { deriveMime, MIME_SNIFF_BYTES } from "./mime";
import {
	findFile,
	getFile,
	InvalidManifestError,
	registerVersion,
	releaseScopeUsage,
	reserveScopeUsage,
	scopeUsage,
	validRelPath,
} from "./fileRegistry";

export {
	AGENT_COPY_DOCUMENT_MAX,
	AGENT_COPY_IMAGE_MAX,
	AGENT_COPY_MAX_BYTES,
	AGENT_COPY_MAX_COPIES,
	AGENT_COPY_TEXT_MAX,
	copyCapOf,
	copyClassOf,
	isPageKind,
	isPresentedKind,
};

export type NotKeptReason = "unsupported" | "too_large" | "cap";

export type CopyOutcome =
	| { copied: true; file: RegisteredFile; version: FileVersion; added: boolean }
	| { copied: false; reason: NotKeptReason };

export interface CopyShownInput {
	userId: OwnerKey;
	deviceId: string;
	sessionId: string;
	workspaceId: string;
	/** Workspace-relative path of the shown file. */
	path: string;
	/** The `kind` the card shows it as (a `PresentedKind`). */
	kind: string;
	/** `PresentedFile.revision`: what the agent showed. */
	shownRevision: string;
	/** The `show_user` call. */
	callId: string;
	/** The assistant turn the call is in (one version per turn). */
	turn?: string;
	/** For a page: the workspace-relative files the page loaded (the client's list, checked here). */
	sources?: string[];
}

/**
 * The files of a page that may go with it: relative plain paths inside the shown file's folder,
 * never the shown file itself, never a secret path (`isSecretPath`, the rule the bundler already
 * applies, and galopin refuses them again), no repeats, at most `MANIFEST_MAX_FILES`.
 * Anything else is dropped rather than refused: the page then simply loads without it.
 */
export function pageSources(path: string, sources: unknown): string[] {
	if (!Array.isArray(sources)) return [];
	const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
	const out: string[] = [];
	const seen = new Set<string>([path]);
	for (const s of sources) {
		if (typeof s !== "string" || seen.has(s)) continue;
		if (!validRelPath(s) || !s.startsWith(dir) || isSecretPath(s)) continue;
		seen.add(s);
		out.push(s);
		if (out.length >= MANIFEST_MAX_FILES) break;
	}
	return out;
}

/** The copy the card has been made for already (no budget is spent on it again). */
function existingCopy(
	file: RegisteredFile | null,
	input: { callId: string }
): FileVersion | undefined {
	return file?.versions.find((v) => callIdsOf(v).includes(input.callId));
}

/**
 * Copy a shown file into Cerea as a version of its agent artifact. Returns `copied: false` with a
 * reason when the file stays a reference (not a kind that is copied, over its cap, or the session
 * is at its caps); a machine that cannot be reached, a refusal and a ticket failure throw.
 */
export async function copyShownFile(
	link: Pick<TransferLink, "filesPush">,
	input: CopyShownInput,
	gate?: TransferGate
): Promise<CopyOutcome> {
	const klass = copyClassOf(input.path, input.kind);
	// A secret path is never copied (galopin refuses it again; this is the first line).
	if (!klass || isSecretPath(input.path)) return { copied: false, reason: "unsupported" };
	const scope: FileScope = {
		kind: "agentSession",
		deviceId: input.deviceId,
		sessionId: input.sessionId,
	};
	const earlier = await findFile(input.userId, scope, input.path);
	const done = existingCopy(earlier, input);
	if (earlier && done) return { copied: true, file: earlier, version: done, added: false };

	const cap = copyCapOf(klass);
	const sources = isPageKind(input.path, input.kind) ? pageSources(input.path, input.sources) : [];
	// A page is one copy; its bytes are reserved at the page's bound and handed back down to what
	// was really stored.
	const reserveBytes = sources.length > 0 ? MANIFEST_MAX_BYTES : cap;
	const reserved = await reserveScopeUsage(
		input.userId,
		scope,
		{ copies: 1, bytes: reserveBytes },
		{ copies: AGENT_COPY_MAX_COPIES, bytes: AGENT_COPY_MAX_BYTES }
	);
	if (!reserved) return { copied: false, reason: "cap" };
	let outcome: Awaited<ReturnType<typeof copyFromMachine>>;
	let storedFiles = 0;
	try {
		const base: CopyFromMachineInput = {
			userId: input.userId,
			deviceId: input.deviceId,
			sessionId: input.sessionId,
			workspaceId: input.workspaceId,
			path: input.path,
			maxBytes: cap,
			author: "agent",
			...(input.turn ? { turn: input.turn } : {}),
			shownRevision: input.shownRevision,
			callId: input.callId,
			replaceSameTurn: true,
		};
		const files: FileManifestEntry[] = [];
		// A page's files go first, within what the page bound leaves after the page's own cap
		// (the page is a text file, at most `AGENT_COPY_TEXT_MAX`).
		let room = MANIFEST_MAX_BYTES - cap;
		for (const rel of sources) {
			if (room <= 0) break;
			try {
				const pushed = await pushFromMachine(link, { ...base, path: rel, maxBytes: room }, gate);
				files.push({ relPath: rel, sha256: pushed.sha256, size: pushed.size });
				storedFiles += pushed.size;
				room -= pushed.size;
			} catch (err) {
				// A file the machine will not give (gone, refused, too big) is left out: the page
				// then loads without it, as it does from the computer. A machine that cannot be
				// reached ends the copy.
				if (err instanceof OpError && (err.code === "unavailable" || err.code === "backend"))
					throw err;
			}
		}
		outcome = await copyFromMachine(link, { ...base, ...(files.length ? { files } : {}) }, gate);
	} catch (err) {
		await releaseScopeUsage(input.userId, scope, { copies: 1, bytes: reserveBytes }).catch(
			() => undefined
		);
		if (err instanceof OpError && err.code === "too_large")
			return { copied: false, reason: "too_large" };
		if (err instanceof InvalidManifestError) return { copied: false, reason: "too_large" };
		throw err;
	}
	// What was reserved above what was stored is handed back (the cap counts bytes kept). The same
	// bytes as the latest version are no new copy: all of it is handed back. This is outside the
	// try above, so a failure here cannot hand the whole reservation back a second time.
	const over = outcome.added ? reserveBytes - (outcome.version.size + storedFiles) : reserveBytes;
	const copies = outcome.added ? 0 : 1;
	if (over > 0 || copies > 0)
		await releaseScopeUsage(input.userId, scope, { copies, bytes: Math.max(over, 0) }).catch(
			(err) => logger.warn({ err }, "agent_copy_release_failed")
		);
	return { copied: true, ...outcome };
}

/** What checking a show asks of the machine (`MachineLink` has all of it). */
export interface ShowLink {
	sessionGet(args: { sessionId: string }): Promise<{ session: { workspaceId: string } }>;
	sessionSync(args: { sessionId: string; limit?: number }): Promise<SyncResult>;
	sessionHistory(args: { sessionId: string; before: string; limit: number }): Promise<HistoryPage>;
}

/** The newest messages read first, then older pages, so a show is looked for in at most this many. */
const SHOW_SYNC_LIMIT = 100;
const SHOW_HISTORY_PAGES = 4;

/** What the machine's own transcript says about a show: never the browser's word. */
export interface VerifiedShow {
	kind: string;
	shownRevision: string;
	/** The machine's id of the assistant message the call is in. */
	turn: string;
}

/** The tool whose completed call shows a file (galopin's `show_user`). */
const SHOW_TOOL = "show_user";

function showIn(
	messages: { message: { id: string }; parts: Part[] }[],
	callId: string,
	path: string
): VerifiedShow | null {
	for (const { message, parts } of messages) {
		for (const part of parts ?? []) {
			if (part.type !== "tool" || part.tool !== SHOW_TOOL || part.callId !== callId) continue;
			if (part.status !== "completed") continue;
			const shown = normalizePresented(part.presented, callId);
			if (shown && shown.path === path)
				return { kind: shown.kind, shownRevision: shown.revision, turn: message.id };
		}
	}
	return null;
}

/**
 * Confirm on the machine that this session exists in this workspace and that `callId` is a
 * completed `show_user` call of it that showed `path` (read from the session's transcript, the
 * newest `SHOW_SYNC_LIMIT` messages and a few older pages: bounded). Null when it cannot be found.
 * A machine that cannot be reached throws, as everywhere else.
 */
export async function verifyShow(
	link: ShowLink,
	q: { sessionId: string; workspaceId: string; path: string; callId: string }
): Promise<VerifiedShow | null> {
	try {
		const { session } = await link.sessionGet({ sessionId: q.sessionId });
		if (session.workspaceId !== q.workspaceId) return null;
		const synced = await link.sessionSync({ sessionId: q.sessionId, limit: SHOW_SYNC_LIMIT });
		if (!("snapshot" in synced)) return null;
		const { snapshot } = synced;
		const found = showIn(snapshot.messages ?? [], q.callId, q.path);
		if (found) return found;
		let before = snapshot.hasMore ? snapshot.before : undefined;
		for (let page = 0; before && page < SHOW_HISTORY_PAGES; page++) {
			const older = await link.sessionHistory({
				sessionId: q.sessionId,
				before,
				limit: SHOW_SYNC_LIMIT,
			});
			const hit = showIn(older.messages ?? [], q.callId, q.path);
			if (hit) return hit;
			before = older.hasMore && older.before && older.before !== before ? older.before : undefined;
		}
		return null;
	} catch (err) {
		// A session the machine does not know, or a machine that cannot page: not a show.
		if (isSessionAlreadyGone(err) || (err instanceof OpError && err.code === "unsupported"))
			return null;
		throw err;
	}
}

export type VerifiedCopyOutcome = CopyOutcome | { copied: false; reason: "not_shown" };

/**
 * `copyShownFile` for a request from the browser, which is trusted for nothing but the names of the
 * session, workspace, path and call: the kind, the revision shown and the turn are read from the
 * machine's own record of the show (`verifyShow`). A copy already made for the call needs no machine.
 */
export async function copyVerifiedShow(
	link: ShowLink & Pick<TransferLink, "filesPush">,
	input: Omit<CopyShownInput, "kind" | "shownRevision" | "turn">,
	gate?: TransferGate
): Promise<VerifiedCopyOutcome> {
	const scope: FileScope = {
		kind: "agentSession",
		deviceId: input.deviceId,
		sessionId: input.sessionId,
	};
	const earlier = await findFile(input.userId, scope, input.path);
	const done = existingCopy(earlier, input);
	if (earlier && done) return { copied: true, file: earlier, version: done, added: false };
	// A scope already at a cap keeps nothing more: answer before the machine is asked (verifyShow
	// is up to 6 machine ops). copyShownFile's reservation still decides the exact case.
	const used = await scopeUsage(input.userId, scope);
	if (used.copies >= AGENT_COPY_MAX_COPIES || used.bytes >= AGENT_COPY_MAX_BYTES)
		return { copied: false, reason: "cap" };
	const shown = await verifyShow(link, input);
	if (!shown) return { copied: false, reason: "not_shown" };
	return copyShownFile(link, { ...input, ...shown }, gate);
}

/**
 * Names one version. The main file's digest does not: two versions can differ only in the files
 * kept with it, and the same content can come back later. The time a version was made does not
 * change while it is kept.
 */
export function agentVersionId(version: Pick<FileVersion, "sha256" | "files" | "at">): string {
	const files = (version.files ?? [])
		.map((file) => [file.relPath, file.sha256])
		.sort(([a], [b]) => (a < b ? -1 : 1));
	return createHash("sha256")
		.update(JSON.stringify([version.sha256, files, version.at.getTime()]))
		.digest("hex");
}

/** One version as the browser sees it: no digests of machine files beyond Cerea's own. */
export interface AgentVersionDto {
	sha256: string;
	size: number;
	mime: string;
	/** `user`: the user's own edit, written back to the computer (ADR 0150 item 4). */
	author: "agent" | "user";
	turn?: string;
	at: string;
	revision?: string;
	shownRevision?: string;
	callId?: string;
	/** Every show this copy stands for (the same bytes shown again are no new version). */
	callIds?: string[];
	/** True when Cerea read a revision other than the one the agent showed. */
	changedSinceShown: boolean;
	files?: { relPath: string; size: number }[];
}

export interface AgentArtifactDto {
	id: string;
	path: string;
	versions: AgentVersionDto[];
}

export function toAgentArtifactDto(file: RegisteredFile): AgentArtifactDto {
	return {
		id: file._id.toHexString(),
		path: file.path,
		versions: file.versions.map((v) => ({
			sha256: v.sha256,
			size: v.size,
			mime: v.mime,
			author: v.author === "user" ? ("user" as const) : ("agent" as const),
			...(v.turn ? { turn: v.turn } : {}),
			at: v.at.toISOString(),
			...(v.revision ? { revision: v.revision } : {}),
			...(v.shownRevision ? { shownRevision: v.shownRevision } : {}),
			...(v.callId ? { callId: v.callId } : {}),
			...(callIdsOf(v).length ? { callIds: callIdsOf(v) } : {}),
			changedSinceShown:
				v.revision !== undefined && v.shownRevision !== undefined && v.revision !== v.shownRevision,
			...(v.files?.length
				? { files: v.files.map((f) => ({ relPath: f.relPath, size: f.size })) }
				: {}),
		})),
	};
}

/** Why an edit was not written back (ADR 0150 item 4). Nothing is queued for any of them. */
export type EditRefusal =
	/** No such artifact or version, or not one the caller owns. */
	| "not_found"
	/** Not a kind that is edited and written back (markdown, a table), or no revision to guard the write with. */
	| "unsupported"
	/** The path is one that is never written (secret files). */
	| "secret"
	/** Over the text cap of item 3. */
	| "too_large"
	/** The session is at its copy caps: a saved edit is a copy in Cerea. */
	| "cap"
	/** Writing files is off here (the deployment's switch, or an older galopin). */
	| "disabled"
	/** The computer is not connected: saving is refused, never queued. */
	| "offline"
	/** The file is no longer at the revision the edit started from, or a newer version exists. */
	| "conflict"
	/** The computer refused or failed for another reason. */
	| "failed"
	/**
	 * The computer took the write, but Cerea could not record the version: the file on the computer
	 * is the edit, the registry does not know it. `revision` is what the computer now holds.
	 */
	| "not_recorded";

export type SaveEditOutcome =
	| { saved: true; file: RegisteredFile; version: FileVersion }
	| { saved: false; reason: "unchanged" }
	| { saved: false; reason: EditRefusal; revision?: string | null };

export interface SaveEditInput {
	userId: OwnerKey;
	fileId: ObjectId;
	/**
	 * The version the edit started from, which must be the latest: its revision guards the write.
	 * Named by the digest of its file, or by `agentVersionId`.
	 */
	baseSha256?: string;
	baseId?: string;
	/** The whole file as the user edited it. */
	content: string;
	/** One editing session of the browser: its saves are one `user` version, as in the chat. */
	session: string;
}

/** What a text file's bytes say about how it is written, so an edit of it is written the same way. */
export interface TextShape {
	/** Starts with a UTF-8 byte order mark. */
	bom: boolean;
	/** `crlf` or `lf` throughout; `other` is mixed or has bare CRs: the text is then written as given. */
	eol: "lf" | "crlf" | "other";
	/** The text ends with a line break (an empty file says nothing: its edit is written as given). */
	finalNewline: boolean | null;
}

/** The shape of a file: its bytes (for the byte order mark) and its text, strictly decoded. */
export function textShapeOf(bytes: Uint8Array, text: string): TextShape {
	const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
	const eol = hasMixedLineEndings(text) ? "other" : /\r\n/.test(text) ? "crlf" : "lf";
	return { bom, eol, finalNewline: text.length === 0 ? null : text.endsWith("\n") };
}

/**
 * The edited text, written the way the file it replaces was: the same line ending, the same
 * trailing newline (or none) and the same byte order mark. The editors work on plain text with
 * LF endings and their own habits about the last line; the file keeps its own.
 */
export function applyTextShape(content: string, shape: TextShape): Buffer {
	let text = content.startsWith("\uFEFF") ? content.slice(1) : content;
	if (shape.eol !== "other") text = text.replace(/\r\n/g, "\n");
	if (shape.eol !== "other" && shape.finalNewline !== null && text.length > 0) {
		const ends = text.endsWith("\n");
		if (shape.finalNewline && !ends) text += "\n";
		else if (!shape.finalNewline && ends) text = text.replace(/\n+$/, "");
	}
	if (shape.eol === "crlf") text = text.replace(/\n/g, "\r\n");
	return Buffer.concat([
		shape.bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0),
		Buffer.from(text, "utf8"),
	]);
}

/** A stored copy's bytes, when it is small enough to be an edited text. */
async function readCopyBytes(userId: OwnerKey, sha256: string): Promise<Buffer | null> {
	const blob = (await findOwnedBlob(userId, sha256))?.blob;
	if (!blob || blob.length > AGENT_COPY_TEXT_MAX) return null;
	const chunks: Buffer[] = [];
	const stream = await collections.blobStore.open(CAS_BUCKET, blob.id);
	for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
	return Buffer.concat(chunks);
}

/** The turn a user version carries: one version per editing session (ADR 0135's rule, as the chat's). */
export const editTurn = (session: string) => `edit:${session}`;

/**
 * The user's edit of an agent's file, written back to the computer and kept as a `user` version.
 *
 * `copyToMachine` writes the bytes with `ifRevision` set to the revision the edited version was
 * read at, so a file the agent (or anyone) changed since is a `conflict` and is never overwritten.
 * Only a write that landed is registered (with the revision the machine answered, so the next save
 * of the session is guarded by it): the registry never holds an edit the computer does not have.
 * A same-session save replaces the session's version, and with it moves the share links pinned to
 * that version (`registerVersion`'s same-turn rule); links pinned to any earlier version stay.
 * Nothing is read from the browser but the digest it edited, the text and the session's name:
 * the machine, workspace and path are the registry's own.
 */
export async function saveAgentEdit(
	link: Pick<TransferLink, "filesPull">,
	input: SaveEditInput,
	gate: TransferGate = realGate
): Promise<SaveEditOutcome> {
	const refuse = (reason: EditRefusal, revision?: string | null): SaveEditOutcome => ({
		saved: false,
		reason,
		...(revision !== undefined ? { revision } : {}),
	});
	const file = await getFile(input.userId, input.fileId);
	if (!file || file.scope.kind !== "agentSession") return refuse("not_found");
	const base = file.versions.find((v) =>
		input.baseId ? agentVersionId(v) === input.baseId : v.sha256 === input.baseSha256
	);
	if (!base) return refuse("not_found");
	if (!agentEditKindOf(file.path) || file.provenance.kind !== "machine")
		return refuse("unsupported");
	// First line; galopin refuses a secret path again (PROTOCOL §9.7).
	if (isSecretPath(file.path)) return refuse("secret");
	// Only the newest version is edited: a newer one means the file moved on under this edit.
	const newest = file.versions.at(-1);
	if (input.baseId ? newest !== base : newest?.sha256 !== base.sha256) return refuse("conflict");
	if (!base.revision) return refuse("unsupported");
	// The edit is written the way the file is: its encoding, line ending, last line and byte order
	// mark. A file that is not UTF-8 is never rewritten (the browser read it as something else).
	if (base.size > AGENT_COPY_TEXT_MAX) return refuse("unsupported");
	const baseBytes = await readCopyBytes(input.userId, base.sha256);
	if (!baseBytes) return refuse("not_found");
	let baseText: string;
	try {
		baseText = new TextDecoder("utf-8", { fatal: true }).decode(baseBytes);
	} catch {
		return refuse("unsupported");
	}
	const shape = textShapeOf(baseBytes, baseText);
	// Mixed line endings cannot be written back as the file had them: a Markdown edit would
	// normalise them. (A table is already refused by the grid check, which sees the same text.)
	if (shape.eol === "other" && agentEditKindOf(file.path) === "markdown")
		return refuse("unsupported");
	const bytes = applyTextShape(input.content, shape);
	if (bytes.length > AGENT_COPY_TEXT_MAX) return refuse("too_large");
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	if (sha256 === base.sha256) return { saved: false, reason: "unchanged" };

	const { deviceId, sessionId } = file.scope;
	const { workspaceId } = file.provenance;
	if (!gate.fileWriteEnabled()) return refuse("disabled");
	const caps = gate.capabilities(deviceId);
	if (!caps) return refuse("offline");
	if (!caps.fileTransfer || !caps.fileWrite) return refuse("disabled");

	// A saved edit is a copy in Cerea: it counts against the session's caps (item 3).
	const reserved = await reserveScopeUsage(
		input.userId,
		file.scope,
		{ copies: 1, bytes: bytes.length },
		{ copies: AGENT_COPY_MAX_COPIES, bytes: AGENT_COPY_MAX_BYTES }
	);
	if (!reserved) return refuse("cap");
	const mime = deriveMime(file.path, bytes.subarray(0, MIME_SNIFF_BYTES));
	let answer: Awaited<ReturnType<typeof copyToMachine>>;
	try {
		// The bytes go into the owner's blob store first (a ticket serves a stored blob); no version
		// names them until the machine has taken them, and the sweep collects them if it never does.
		// Stored under the key a write uses, as uploads are: a share link reads by that key alone.
		await putContentBlob(collections.blobStore, await writeOwnerKey(input.userId), bytes, {
			maxBytes: AGENT_COPY_TEXT_MAX,
		});
		answer = await copyToMachine(
			link,
			{
				userId: input.userId,
				blob: { sha256, size: bytes.length, mime },
				deviceId,
				sessionId,
				workspaceId,
				path: file.path,
				ifRevision: base.revision,
			},
			gate
		);
	} catch (err) {
		await releaseScopeUsage(input.userId, file.scope, {
			copies: 1,
			bytes: bytes.length,
		}).catch(() => undefined);
		if (!(err instanceof OpError)) throw err;
		if (err.code === "conflict") {
			const now = err.details?.revision;
			return refuse("conflict", typeof now === "string" ? now : null);
		}
		if (err.code === "unavailable") return refuse("offline");
		if (err.code === "forbidden" || err.code === "unsupported") return refuse("disabled");
		if (err.code === "too_large") return refuse("too_large");
		logger.warn({ code: err.code }, "agent_edit_write_failed");
		return refuse("failed");
	}
	// The session's own earlier version, which this one replaces (registerVersion's same-turn rule).
	const replaces = base.author === "user" && base.turn === editTurn(input.session);
	let registeredAs: Awaited<ReturnType<typeof registerVersion>>;
	try {
		registeredAs = await registerVersion({
			userId: input.userId,
			scope: file.scope,
			path: file.path,
			provenance: file.provenance,
			version: {
				sha256,
				size: bytes.length,
				mime,
				author: "user",
				turn: editTurn(input.session),
				at: new Date(),
				...(answer.entry.revision ? { revision: answer.entry.revision } : {}),
			},
			replaceSameTurn: true,
		});
	} catch (err) {
		// The computer has the edit and the registry does not: say so, never "saved".
		logger.error(
			{ err: String(err), revision: answer.entry.revision ?? null },
			"agent_edit_registered_failed"
		);
		// The registry may have taken the write before the error reached us: look before giving up.
		const now = await getFile(input.userId, input.fileId).catch(() => null);
		const kept = now?.versions.find((v) => v.sha256 === sha256);
		if (now && kept) return { saved: true, file: now, version: kept };
		await releaseScopeUsage(input.userId, file.scope, { copies: 1, bytes: bytes.length }).catch(
			() => undefined
		);
		return refuse("not_recorded", answer.entry.revision ?? null);
	}
	const { file: registered, added } = registeredAs;
	if (!added)
		await releaseScopeUsage(input.userId, file.scope, { copies: 1, bytes: bytes.length }).catch(
			() => undefined
		);
	else if (replaces && !registered.versions.some((v) => v.sha256 === base.sha256))
		// The version this one replaced is gone: its copy and bytes are no longer kept.
		await releaseScopeUsage(input.userId, file.scope, { copies: 1, bytes: base.size }).catch(
			() => undefined
		);
	const version = registered.versions.find((v) => v.sha256 === sha256);
	if (!version) throw new Error("The saved edit is not in the registry.");
	return { saved: true, file: registered, version };
}
