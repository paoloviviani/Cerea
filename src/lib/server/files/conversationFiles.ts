/**
 * The files of a chat and their versions, each under a stable id (docs/dev/conversation-files.md).
 *
 * Every function takes a conversation the caller has already checked the owner of; an id of
 * another conversation is simply not found. Grouping, numbering and "current" are the version
 * logic of `execution/fileVersions.ts`; this only computes it for every name at once, from two
 * queries, and writes nothing.
 */
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { collections } from "#lib/server/database.ts";
import {
	assignVersionNumbers,
	currentOfName,
	onBranch,
	pickAttachment,
	planSentAttachments,
	sortByVersion,
	type Branch,
} from "#lib/server/execution/fileVersions.ts";
import {
	MCP_APP_FILE_TOOL,
	WithheldDeliverableError,
	openDeliverable,
} from "#lib/server/execution/deliverables.ts";
import { openFile, withheldMessage, withheldOf } from "#lib/server/files/downloadFile.ts";
import { lockActive } from "#lib/server/documents/live/turnLock.ts";
import { SESSION_MAX_AGE_MS, getLive } from "#lib/server/documents/live/liveDocumentStore.ts";
import { conversationBusy } from "#lib/server/schedules/chatTurn.ts";
import { EDITOR_TOOL } from "#lib/server/euroOffice/kinds.ts";
import { PDF_EDITOR_TOOL } from "#lib/utils/pdfEditorTool.ts";
import type { CodeExecutionOutput } from "#lib/types/CodeExecutionOutput.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message, MessageFile, WithheldByPrivacy } from "#lib/types/Message.ts";
import {
	attachmentVersionId,
	conversationFileId,
	isFileId,
	isVersionId,
	outputVersionId,
} from "./fileIds";

/**
 * `user`: attached by the user, or saved from an editor. `assistant`: written by an answer.
 * `tool`: brought in or produced by a tool or a run that no answer is recorded as the author of.
 */
export type VersionAuthorKind = "assistant" | "user" | "tool";

export interface ConversationFileVersion {
	id: string;
	fileId: string;
	name: string;
	mime: string;
	/** Null when the bytes are gone. */
	size: number | null;
	/** The stored hash. A running turn may still change a stored version's bytes, and this. */
	sha256: string;
	author: VersionAuthorKind;
	messageId: string | null;
	createdAt: Date;
	/** The number among the versions of its name, as the assistant sees it. */
	version: number;
	/** What this version was made from; `versionId` is null when that is no longer listed. */
	basedOn?: { versionId: string | null; name: string; sha256: string };
	available: boolean;
	isAttachment: boolean;
	withheld?: WithheldByPrivacy;
	/** Typing an editor sent after the assistant's turn closed it: kept, never the newest. */
	side?: true;
	/** The version the file's name resolves to on the branch asked about. */
	current: boolean;
}

export interface ConversationFile {
	id: string;
	name: string;
	/** Oldest number first. */
	versions: ConversationFileVersion[];
	currentVersionId: string | null;
}

type OwnedConversation = Pick<Conversation, "_id">;

type Source = { type: "output" } | { type: "stored" } | { type: "inline"; base64: string };

type Entry = {
	version: ConversationFileVersion;
	source: Source;
	/** When it last became the newest content of its name (ms). */
	liveAt: number;
	row?: CodeExecutionOutput;
	/** An attachment's message is on the branch asked about, or a row counts on it. */
	onBranch: boolean;
};

interface Index {
	files: ConversationFile[];
	sources: Map<string, Source>;
}

const PASTE_MIME = "application/vnd.chatui.clipboard";

type LoadedMessage = Pick<Message, "id" | "from" | "files" | "createdAt" | "ancestors">;
type Loaded = {
	createdAt?: Date;
	messages?: LoadedMessage[];
	rows: CodeExecutionOutput[];
};

/** The first query: the messages' files and every stored row, only the fields used. */
async function load(conversation: OwnedConversation): Promise<Loaded | undefined> {
	const [loaded] = await collections.conversations
		.aggregate<Loaded>([
			{ $match: { _id: conversation._id } },
			{
				$project: {
					createdAt: 1,
					"messages.id": 1,
					"messages.from": 1,
					"messages.createdAt": 1,
					"messages.ancestors": 1,
					"messages.files": 1,
				},
			},
			{
				$lookup: {
					from: collections.codeExecutionOutputs.collectionName,
					localField: "_id",
					foreignField: "conversationId",
					as: "rows",
				},
			},
			{
				$project: {
					createdAt: 1,
					messages: 1,
					"rows._id": 1,
					"rows.name": 1,
					"rows.sha256": 1,
					"rows.mime": 1,
					"rows.size": 1,
					"rows.version": 1,
					"rows.tool": 1,
					"rows.createdAt": 1,
					"rows.latestAt": 1,
					"rows.messageIds": 1,
					"rows.turnMessageId": 1,
					"rows.derivedFromSha256": 1,
					"rows.derivedFromName": 1,
					"rows.earlierShas": 1,
					"rows.withheld": 1,
					"rows.sideVersion": 1,
				},
			},
		])
		.toArray();
	return loaded;
}

/** The second query: size and withholding of the attachments kept in the store. */
async function storedAttachments(conversationId: string, hashes: string[]) {
	const found = new Map<string, { size: number; withheld?: WithheldByPrivacy }>();
	if (hashes.length === 0) return found;
	const prefix = `${conversationId}-`;
	const blobs = await collections.blobStore.find("files", {
		filename: { $in: hashes.map((hash) => prefix + hash) },
		"metadata.conversation": conversationId,
	});
	for (const blob of blobs) {
		const hash = blob.filename.slice(prefix.length);
		const withheld = found.get(hash)?.withheld ?? withheldOf(blob.metadata);
		found.set(hash, { size: blob.length, ...(withheld ? { withheld } : {}) });
	}
	return found;
}

/** The branch of a message, from the messages already read (`branchOf`'s rule). */
function branchAmong(messages: LoadedMessage[], leafId: string | undefined): Branch | undefined {
	const leaf = leafId ? messages.find((m) => m.id === leafId) : undefined;
	return leaf?.ancestors ? new Set([...leaf.ancestors, leaf.id]) : undefined;
}

type Attached = {
	file: MessageFile;
	message: LoadedMessage;
	/** The name the file is grouped by. */
	lineage: string;
	ordinal: number;
	sha256: string;
	inlineSize?: number;
};

/**
 * Every attachment with the name it is a version of: the uploaded name. A paste has no name of
 * its own, so it goes by its mount name, which is what a file made from it is saved under.
 */
function attachmentsOf(messages: LoadedMessage[], fallback: Date): Attached[] {
	const mountNames = new Map(
		planSentAttachments(messages, fallback).map((p) => [`${p.file.type}:${p.file.value}`, p.name])
	);
	return messages.flatMap((message) => {
		const seen = new Map<string, number>();
		return (message.files ?? []).flatMap((file): Attached[] => {
			if (typeof file?.name !== "string" || typeof file.value !== "string") return [];
			const bytes = file.type === "base64" ? Buffer.from(file.value, "base64") : undefined;
			const sha256 = bytes ? createHash("sha256").update(bytes).digest("hex") : file.value;
			const identity = JSON.stringify([file.name, sha256]);
			const ordinal = seen.get(identity) ?? 0;
			seen.set(identity, ordinal + 1);
			const mounted =
				file.mime === PASTE_MIME ? mountNames.get(`${file.type}:${file.value}`) : undefined;
			return [
				{
					file,
					message,
					lineage: mounted ?? file.name,
					ordinal,
					sha256,
					...(bytes ? { inlineSize: bytes.byteLength } : {}),
				},
			];
		});
	});
}

function authorOfRow(row: CodeExecutionOutput): VersionAuthorKind {
	if (row.tool === EDITOR_TOOL || row.tool === PDF_EDITOR_TOOL) return "user";
	return row.tool || row.turnMessageId ? "assistant" : "tool";
}

/** What a stored row says it was made from, found among the versions listed. */
function basedOn(entry: Entry, byName: Map<string, Entry[]>): ConversationFileVersion["basedOn"] {
	const sha256 = entry.row?.derivedFromSha256;
	if (!sha256) return undefined;
	const name = entry.row?.derivedFromName ?? entry.version.name;
	const made = entry.version.createdAt.getTime();
	const same = (other: Entry) =>
		other !== entry &&
		(other.version.sha256 === sha256 || !!other.row?.earlierShas?.includes(sha256));
	const candidates = (byName.get(name) ?? []).filter(same);
	// The same bytes may be there more than once: the last one that existed by then.
	const before = candidates.filter((c) => c.version.createdAt.getTime() <= made);
	const source = (before.length ? before : candidates).at(-1);
	return { versionId: source?.version.id ?? null, name, sha256 };
}

async function buildIndex(
	conversation: OwnedConversation,
	options: { leafId?: string } = {}
): Promise<Index> {
	const loaded = await load(conversation);
	if (!loaded) return { files: [], sources: new Map() };
	const cid = conversation._id.toString();
	const messages = loaded.messages ?? [];
	const fallback = loaded.createdAt ?? new Date(0);
	const branch = branchAmong(messages, options.leafId);
	const branchMessages = messages.filter((m) => !branch || branch.has(m.id));
	const attached = attachmentsOf(messages, fallback);
	const stored = await storedAttachments(cid, [
		...new Set(attached.filter((a) => a.file.type === "hash").map((a) => a.sha256)),
	]);
	const rows = loaded.rows.filter((row) => row.tool !== MCP_APP_FILE_TOOL);

	// A privacy rule that refused these bytes anywhere in the chat refuses them everywhere.
	const withheld = new Map<string, WithheldByPrivacy>();
	for (const a of attached) if (a.file.withheld) withheld.set(a.sha256, a.file.withheld);
	for (const [hash, blob] of stored) if (blob.withheld) withheld.set(hash, blob.withheld);
	for (const row of rows) if (row.withheld) withheld.set(row.sha256, row.withheld);
	const withheldFor = (sha256: string) => {
		const rule = withheld.get(sha256);
		return rule ? { withheld: rule } : {};
	};

	const byName = new Map<string, Entry[]>();
	const rowsByName = new Map<string, CodeExecutionOutput[]>();
	const attachedByName = new Map<string, Entry[]>();
	const add = <T>(map: Map<string, T[]>, key: string, value: T) => {
		const list = map.get(key);
		if (list) list.push(value);
		else map.set(key, [value]);
	};

	for (const a of attached) {
		const blob = stored.get(a.sha256);
		const at = a.message.createdAt ?? fallback;
		const size = a.inlineSize ?? blob?.size ?? null;
		const entry: Entry = {
			version: {
				id: attachmentVersionId(cid, a.message.id, a.file.name, a.sha256, a.ordinal),
				fileId: conversationFileId(cid, a.lineage),
				name: a.file.name,
				mime: a.file.mime,
				size,
				sha256: a.sha256,
				author: a.message.from === "assistant" ? "tool" : "user",
				messageId: a.message.id,
				createdAt: at,
				version: a.file.version ?? 1,
				available: size !== null,
				isAttachment: true,
				...withheldFor(a.sha256),
				current: false,
			},
			source:
				a.file.type === "base64" ? { type: "inline", base64: a.file.value } : { type: "stored" },
			liveAt: at.getTime(),
			onBranch: !branch || branch.has(a.message.id),
		};
		add(attachedByName, a.lineage, entry);
		add(byName, a.lineage, entry);
	}
	for (const row of rows) add(rowsByName, row.name, row);

	// The plans the version logic resolves a name through: the whole chat's for numbering, the
	// branch's for what is current.
	const wholePlan = planSentAttachments(messages, fallback);
	const branchPlan = branch ? planSentAttachments(branchMessages, fallback) : wholePlan;

	for (const [name, named] of rowsByName) {
		named.sort(
			(a, b) =>
				a.createdAt.getTime() - b.createdAt.getTime() ||
				a._id.toString().localeCompare(b._id.toString())
		);
		const taken = pickAttachment(wholePlan, name);
		assignVersionNumbers(named, taken ? (taken.file.version ?? 1) : undefined);
		for (const row of sortByVersion(named)) {
			add(byName, name, {
				version: {
					id: outputVersionId(row._id),
					fileId: conversationFileId(cid, name),
					name,
					mime: row.mime,
					size: row.size,
					sha256: row.sha256,
					author: authorOfRow(row),
					messageId: row.turnMessageId ?? row.messageIds?.[0] ?? null,
					createdAt: row.createdAt,
					version: row.version ?? 0,
					available: true,
					isAttachment: false,
					...withheldFor(row.sha256),
					...(row.sideVersion ? { side: true as const } : {}),
					current: false,
				},
				source: { type: "output" },
				liveAt: (row.latestAt ?? row.createdAt).getTime(),
				row,
				onBranch: onBranch(row, branch),
			});
		}
	}

	const files: Array<ConversationFile & { since: number }> = [];
	const sources = new Map<string, Source>();
	for (const [name, entries] of byName) {
		const visible = entries.filter((e) => e.onBranch);
		if (visible.length === 0) continue;

		const produced = visible.filter((e) => !e.version.isAttachment && !e.version.side);
		const attachments = visible.filter((e) => e.version.isAttachment);
		// The version logic does not plan a withheld attachment: it is current only when there is
		// nothing else.
		const readable = attachments.filter((e) => !e.version.withheld);
		const sent = readable.length || produced.length ? readable : attachments;
		const planned = pickAttachment(branchPlan, name);
		// The attachment the name stands for, at its latest sending; identical content sent under
		// another name first is not in the plan under this one.
		const candidate =
			sent.filter((e) => e.version.sha256 === planned?.file.value).at(-1) ?? sent.at(-1);
		const picked = currentOfName(
			candidate &&
				(candidate.version.sha256 === planned?.file.value
					? (planned.sentAt ?? candidate.liveAt)
					: candidate.liveAt),
			produced.map((e) => e.liveAt)
		);
		const current = picked === "attachment" ? candidate : produced[picked];
		if (current) current.version.current = true;

		for (const entry of visible) {
			const source = basedOn(entry, byName);
			if (source) entry.version.basedOn = source;
			sources.set(entry.version.id, entry.source);
		}
		const versions = visible.map((e) => e.version).sort((a, b) => a.version - b.version);
		files.push({
			id: versions[0].fileId,
			name,
			versions,
			currentVersionId: current?.version.id ?? null,
			since: Math.min(...versions.map((v) => v.createdAt.getTime())),
		});
	}
	files.sort((a, b) => a.since - b.since || a.name.localeCompare(b.name));
	return { files: files.map(({ since: _, ...file }) => file), sources };
}

/**
 * The chat's files. With `leafId`, only what that message's branch of the conversation tree sent
 * or made, and "current" is that branch's; without it (or for a message the chat does not have),
 * everything, with one current version per file across the chat.
 */
export async function listConversationFiles(
	conversation: OwnedConversation,
	options: { leafId?: string } = {}
): Promise<ConversationFile[]> {
	return (await buildIndex(conversation, options)).files;
}

/** The file with this id, or null when this chat has none. */
export async function findConversationFile(
	conversation: OwnedConversation,
	fileId: string
): Promise<ConversationFile | null> {
	if (!isFileId(fileId)) return null;
	const { files } = await buildIndex(conversation);
	return files.find((f) => f.id === fileId) ?? null;
}

async function locateVersion(conversation: OwnedConversation, versionId: string) {
	if (!isVersionId(versionId)) return null;
	const { files, sources } = await buildIndex(conversation);
	for (const file of files) {
		const version = file.versions.find((v) => v.id === versionId);
		const source = sources.get(versionId);
		if (version && source) return { file, version, source };
	}
	return null;
}

/** The version with this id and its file, or null when this chat has none. */
export async function findFileVersion(
	conversation: OwnedConversation,
	versionId: string
): Promise<{ file: ConversationFile; version: ConversationFileVersion } | null> {
	const found = await locateVersion(conversation, versionId);
	return found ? { file: found.file, version: found.version } : null;
}

export type OpenedVersion =
	| { status: "ok"; name: string; mime: string; size: number; stream: Readable }
	| { status: "withheld"; message: string }
	| { status: "unavailable" };

/**
 * The bytes of a version, read by the same functions the download routes use (which check the
 * chat they belong to and refuse a withheld file). Null when this chat has no such version.
 */
export async function openVersionBytes(
	conversation: OwnedConversation,
	versionId: string
): Promise<OpenedVersion | null> {
	const found = await locateVersion(conversation, versionId);
	if (!found) return null;
	const { version, source } = found;
	const refused = (withheld: WithheldByPrivacy): OpenedVersion => ({
		status: "withheld",
		message: withheldMessage(withheld),
	});
	if (version.withheld) return refused(version.withheld);
	const { name, mime } = version;

	if (source.type === "inline") {
		const bytes = Buffer.from(source.base64, "base64");
		return { status: "ok", name, mime, size: bytes.byteLength, stream: Readable.from([bytes]) };
	}
	try {
		if (source.type === "stored") {
			const file = await openFile(version.sha256, conversation._id);
			return { status: "ok", name, mime, size: file.length, stream: file.stream };
		}
		const file = await openDeliverable(conversation._id, version.sha256);
		return file
			? { status: "ok", name, mime, size: file.size, stream: file.stream }
			: { status: "unavailable" };
	} catch (err) {
		if (err instanceof WithheldDeliverableError) return refused(err.withheld);
		const status = (err as { status?: number }).status;
		// Gone, or not this chat's own bytes (a copy that only names them).
		if (status === 404 || status === 403) return { status: "unavailable" };
		throw err;
	}
}

export interface FileLockState {
	/**
	 * `holds_file`: the assistant's turn has taken this file from the Office editor.
	 * `reply_running`: a reply is being generated in the chat, which may write any file: without
	 * an open editor nothing records which.
	 */
	assistant: "holds_file" | "reply_running" | "idle";
	/** The file is open for editing in the built-in Office editor. */
	editorOpen: boolean;
}

/** Whether the assistant is working on a file now; null when this chat has no such file. */
export async function lockStateFor(
	conversation: OwnedConversation,
	fileId: string
): Promise<FileLockState | null> {
	const file = await findConversationFile(conversation, fileId);
	if (!file) return null;
	const live = await getLive(conversation._id, file.name);
	const now = Date.now();
	const assistant = lockActive(live, now)
		? "holds_file"
		: (await conversationBusy(conversation._id, new Date(now)))
			? "reply_running"
			: "idle";
	const editorOpen = !!live?.sessions.some((s) => s.openedAt.getTime() > now - SESSION_MAX_AGE_MS);
	return { assistant, editorOpen };
}
