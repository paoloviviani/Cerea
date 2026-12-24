/**
 * The files of a chat and their versions, each under a stable id (docs/dev/conversation-files.md).
 *
 * Every function takes a conversation the caller has already checked the owner of; an id of
 * another conversation is simply not found. Grouping, numbering and "current" are the version
 * logic of `execution/fileVersions.ts`; this only computes it for every name at once, from two
 * parallel queries (and the ancestors of a few messages, when a branch matters), and writes
 * nothing.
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
import {
	STORED_ENTRY_ORDER,
	openFile,
	withheldMessage,
	withheldOf,
} from "#lib/server/files/downloadFile.ts";
import { lockActive } from "#lib/server/documents/live/turnLock.ts";
import { SESSION_MAX_AGE_MS, getLive } from "#lib/server/documents/live/liveDocumentStore.ts";
import { conversationBusy } from "#lib/server/schedules/chatTurn.ts";
import { EDITOR_TOOL } from "#lib/server/euroOffice/kinds.ts";
import { APP_EDIT_TOOL } from "#lib/utils/appEditTool.ts";
import { PDF_EDITOR_TOOL } from "#lib/utils/pdfEditorTool.ts";
import type { CodeExecutionOutput } from "#lib/types/CodeExecutionOutput.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message, MessageFile, WithheldByPrivacy } from "#lib/types/Message.ts";
import {
	attachmentVersionId,
	conversationFileId,
	pastedFileId,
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
	/** Opaque. Changes when the content changes; not a checksum of the bytes served. */
	contentKey: string;
	author: VersionAuthorKind;
	messageId: string | null;
	createdAt: Date;
	/** The number among the versions of its name, as the assistant sees it: a label, not unique. */
	version: number;
	/** What this version was made from; `versionId` is null when that is no longer listed. */
	basedOn?: { versionId: string | null; name: string; contentKey: string };
	available: boolean;
	isAttachment: boolean;
	withheld?: WithheldByPrivacy;
	/** Typing an editor sent after the assistant's turn closed it: not the newest unless restored. */
	side?: true;
	/** The version the file resolves to on the branch asked about. */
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
/** `pastedName`'s form, with the " (n)" a taken name gets. */
const PASTE_MOUNT_NAME = /^pasted-\d+( \(\d+\))?\.(txt|json)$/;

type LoadedMessage = Pick<Message, "id" | "from" | "files" | "createdAt">;
type Ancestry = Pick<Message, "id" | "ancestors">;

const ROW_FIELDS = {
	name: 1,
	sha256: 1,
	mime: 1,
	size: 1,
	version: 1,
	tool: 1,
	createdAt: 1,
	latestAt: 1,
	messageIds: 1,
	turnMessageId: 1,
	derivedFromSha256: 1,
	derivedFromName: 1,
	earlierShas: 1,
	withheld: 1,
	sideVersion: 1,
} as const;

/**
 * The messages' files and every stored row, only the fields used. Two queries: joined, the
 * document could pass MongoDB's 16 MB limit.
 */
async function load(conversation: OwnedConversation) {
	const [loaded, rows] = await Promise.all([
		collections.conversations.findOne(
			{ _id: conversation._id },
			{
				projection: {
					createdAt: 1,
					"messages.id": 1,
					"messages.from": 1,
					"messages.createdAt": 1,
					"messages.files": 1,
				},
			}
		),
		collections.codeExecutionOutputs
			.find({ conversationId: conversation._id }, { projection: ROW_FIELDS })
			.toArray(),
	]);
	return loaded ? { ...loaded, rows } : undefined;
}

/**
 * The branches of some messages (`branchOf`'s rule, in one query). Every message stores all its
 * ancestors, so they are only read for the messages whose branch is needed.
 */
async function branchesOf(conversation: OwnedConversation, ids: string[]) {
	const branches = new Map<string, Branch>();
	if (ids.length === 0) return branches;
	const [found] = await collections.conversations
		.aggregate<{ messages: Ancestry[] }>([
			{ $match: { _id: conversation._id } },
			{
				$project: {
					messages: {
						$filter: {
							input: { $ifNull: ["$messages", []] },
							as: "m",
							cond: { $in: ["$$m.id", ids] },
						},
					},
				},
			},
			{ $project: { "messages.id": 1, "messages.ancestors": 1 } },
		])
		.toArray();
	for (const message of found?.messages ?? []) {
		if (message.ancestors) {
			branches.set(message.id, new Set([...message.ancestors, message.id]));
		}
	}
	return branches;
}

/** Size and withholding of the attachments kept in the store. */
async function storedAttachments(conversationId: string, hashes: string[]) {
	const found = new Map<string, { size: number; withheld?: WithheldByPrivacy }>();
	if (hashes.length === 0) return found;
	const prefix = `${conversationId}-`;
	const blobs = await collections.blobStore.find(
		"files",
		{
			filename: { $in: hashes.map((hash) => prefix + hash) },
			"metadata.conversation": conversationId,
		},
		// The order `openFile` reads in: the first entry of a hash is the one it serves.
		{ sort: STORED_ENTRY_ORDER }
	);
	for (const blob of blobs) {
		const hash = blob.filename.slice(prefix.length);
		const first = found.get(hash);
		const withheld = first?.withheld ?? withheldOf(blob.metadata);
		found.set(hash, { size: first?.size ?? blob.length, ...(withheld ? { withheld } : {}) });
	}
	return found;
}

type Attached = {
	file: MessageFile;
	message: LoadedMessage;
	ordinal: number;
	sha256: string;
	inlineSize?: number;
};

/** A privacy rule that refused these bytes anywhere in the chat refuses them everywhere. */
function withheldDigests(
	attached: Attached[],
	stored: Awaited<ReturnType<typeof storedAttachments>>,
	rows: { sha256: string; withheld?: WithheldByPrivacy }[]
): Map<string, WithheldByPrivacy> {
	const withheld = new Map<string, WithheldByPrivacy>();
	for (const a of attached) if (a.file.withheld) withheld.set(a.sha256, a.file.withheld);
	for (const [hash, blob] of stored) if (blob.withheld) withheld.set(hash, blob.withheld);
	for (const row of rows) if (row.withheld) withheld.set(row.sha256, row.withheld);
	return withheld;
}

/** The rule that withheld these bytes, from a message, the attachment store or a run's rows. */
export async function digestWithheld(
	conversation: OwnedConversation,
	sha256: string
): Promise<WithheldByPrivacy | undefined> {
	const loaded = await load(conversation);
	if (!loaded) return undefined;
	const stored = await storedAttachments(conversation._id.toString(), [sha256]);
	return withheldDigests(attachmentsOf(loaded.messages ?? []), stored, loaded.rows).get(sha256);
}

/** Every attachment of the chat, in message order. */
function attachmentsOf(messages: LoadedMessage[]): Attached[] {
	return messages.flatMap((message) => {
		const seen = new Map<string, number>();
		return (message.files ?? []).flatMap((file): Attached[] => {
			if (typeof file?.name !== "string" || typeof file.value !== "string") return [];
			const bytes = file.type === "base64" ? Buffer.from(file.value, "base64") : undefined;
			const sha256 = bytes ? createHash("sha256").update(bytes).digest("hex") : file.value;
			const identity = JSON.stringify([file.name, sha256]);
			const ordinal = seen.get(identity) ?? 0;
			seen.set(identity, ordinal + 1);
			return [
				{
					file,
					message,
					ordinal,
					sha256,
					...(bytes ? { inlineSize: bytes.byteLength } : {}),
				},
			];
		});
	});
}

/** The version id of each of a message's attached files, in their order. */
export function messageAttachmentVersions(
	conversationId: string,
	message: LoadedMessage
): Array<{ file: MessageFile; versionId: string }> {
	return attachmentsOf([message]).map((a) => ({
		file: a.file,
		versionId: attachmentVersionId(conversationId, message.id, a.file.name, a.sha256, a.ordinal),
	}));
}

const identityOf = (file: { type: string; value: string }) => `${file.type}:${file.value}`;

/**
 * The messages' files as each branch mounts them. A paste has no name of its own: it goes by its
 * mount name, which counts the pastes of the branch, and which a file made from it is saved under.
 */
function mountPlans(messages: LoadedMessage[], fallback: Date, branches: Map<string, Branch>) {
	const whole = planSentAttachments(messages, fallback);
	const made = new Map<string, typeof whole>();
	return {
		whole,
		/** The plan of a message's branch; the whole chat's when it has none. */
		of(messageId: string | undefined) {
			const branch = messageId ? branches.get(messageId) : undefined;
			if (!messageId || !branch) return whole;
			let plan = made.get(messageId);
			if (!plan) {
				plan = planSentAttachments(
					messages.filter((m) => branch.has(m.id)),
					fallback
				);
				made.set(messageId, plan);
			}
			return plan;
		},
	};
}

function authorOfRow(row: CodeExecutionOutput): VersionAuthorKind {
	if (row.tool === EDITOR_TOOL || row.tool === PDF_EDITOR_TOOL || row.tool === APP_EDIT_TOOL) {
		return "user";
	}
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
		(other.version.contentKey === sha256 || !!other.row?.earlierShas?.includes(sha256));
	const candidates = (byName.get(name) ?? []).filter(same);
	// The same bytes may be there more than once: the last one that existed by then.
	const before = candidates.filter((c) => c.version.createdAt.getTime() <= made);
	const source = (before.length ? before : candidates).at(-1);
	return { versionId: source?.version.id ?? null, name, contentKey: sha256 };
}

/** One file: the attachments of an uploaded name or of one paste, and the results saved as it. */
type Group = { paste?: string; name: string; entries: Entry[] };

async function buildIndex(
	conversation: OwnedConversation,
	options: { leafId?: string } = {}
): Promise<Index> {
	const loaded = await load(conversation);
	if (!loaded) return { files: [], sources: new Map() };
	const cid = conversation._id.toString();
	const messages = loaded.messages ?? [];
	const fallback = loaded.createdAt ?? new Date(0);
	const attached = attachmentsOf(messages);
	const rows = loaded.rows.filter((row) => row.tool !== MCP_APP_FILE_TOOL);

	// A paste is one file by its content, named after the first message that carries it.
	const pastes = new Map<string, Attached>();
	const pasteOf = new Map<string, string>();
	for (const a of attached) {
		if (a.file.mime !== PASTE_MIME) continue;
		if (!pastes.has(a.sha256)) pastes.set(a.sha256, a);
		pasteOf.set(identityOf(a.file), a.sha256);
	}
	const producersOf = (row: CodeExecutionOutput) => [
		...new Set([...(row.messageIds ?? []), ...(row.turnMessageId ? [row.turnMessageId] : [])]),
	];
	const pasteNames = new Set([...pastes.values()].map((a) => a.file.name));
	const mayBePaste = (name: string) => PASTE_MOUNT_NAME.test(name) || pasteNames.has(name);

	const needed = new Set<string>(options.leafId ? [options.leafId] : []);
	if (pastes.size > 0) {
		for (const a of attached) if (a.file.mime === PASTE_MIME) needed.add(a.message.id);
		for (const row of rows) {
			if (mayBePaste(row.name)) for (const id of producersOf(row)) needed.add(id);
		}
	}
	const [stored, branches] = await Promise.all([
		storedAttachments(cid, [
			...new Set(attached.filter((a) => a.file.type === "hash").map((a) => a.sha256)),
		]),
		branchesOf(conversation, [...needed]),
	]);
	const plans = mountPlans(messages, fallback, branches);
	const branch = options.leafId ? branches.get(options.leafId) : undefined;
	const branchPlan = plans.of(options.leafId);

	const withheld = withheldDigests(attached, stored, rows);
	const withheldFor = (sha256: string) => {
		const rule = withheld.get(sha256);
		return rule ? { withheld: rule } : {};
	};

	/** The paste a name stands for in a plan, by the lookup the assistant's tools use. */
	const pasteNamed = (plan: typeof branchPlan, name: string) => {
		const picked =
			pickAttachment(plan, name) ??
			plan.filter((p) => p.file.type === "base64" && p.name === name).at(-1);
		return picked && pasteOf.get(identityOf(picked.file));
	};
	/** The mount name of a paste in a plan; none when the plan leaves it out (withheld). */
	const mountName = (plan: typeof branchPlan, sha256: string) =>
		plan.find((p) => pasteOf.get(identityOf(p.file)) === sha256)?.name;
	const pasteName = (sha256: string, a: Attached) =>
		mountName(branch ? branchPlan : plans.of(a.message.id), sha256) ?? a.file.name;

	const groups = new Map<string, Group>();
	const groupOf = (paste: string | undefined, name: string) => {
		const key = paste === undefined ? `n:${name}` : `p:${paste}`;
		let group = groups.get(key);
		if (!group) {
			const first = paste === undefined ? undefined : pastes.get(paste);
			group =
				paste !== undefined && first
					? { paste, name: pasteName(paste, first), entries: [] }
					: { name, entries: [] };
			groups.set(key, group);
		}
		return group;
	};
	/** The file(s) a stored result is a version of. */
	const groupsOfRow = (row: CodeExecutionOutput): Group[] => {
		if (pastes.size === 0 || !mayBePaste(row.name)) return [groupOf(undefined, row.name)];
		const under = (plan: typeof branchPlan) => groupOf(pasteNamed(plan, row.name), row.name);
		if (branch) return [under(branchPlan)];
		const producers = producersOf(row);
		if (producers.length > 0) return [...new Set(producers.map((id) => under(plans.of(id))))];
		// No message recorded: it counts on every branch, so for every paste that goes by the name
		// on the branch of any message that sent it.
		const named = new Set(
			attached
				.filter((a) => a.file.mime === PASTE_MIME)
				.map((a) => pasteNamed(plans.of(a.message.id), row.name))
				.filter((sha256) => sha256 !== undefined)
		);
		return named.size
			? [...named].map((sha256) => groupOf(sha256, row.name))
			: [groupOf(undefined, row.name)];
	};

	// The names a stored result may say it was made from.
	const byName = new Map<string, Entry[]>();
	const addByName = (name: string, entry: Entry) => {
		const list = byName.get(name);
		if (list) list.push(entry);
		else byName.set(name, [entry]);
	};

	for (const a of attached) {
		const blob = stored.get(a.sha256);
		const at = a.message.createdAt ?? fallback;
		const size = a.inlineSize ?? blob?.size ?? null;
		const entry: Entry = {
			version: {
				id: attachmentVersionId(cid, a.message.id, a.file.name, a.sha256, a.ordinal),
				fileId: "",
				name: a.file.name,
				mime: a.file.mime,
				size,
				contentKey: a.sha256,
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
		const paste = a.file.mime === PASTE_MIME ? a.sha256 : undefined;
		groupOf(paste, a.file.name).entries.push(entry);
		addByName((paste && mountName(plans.of(a.message.id), paste)) || a.file.name, entry);
	}

	const rowsByName = new Map<string, CodeExecutionOutput[]>();
	for (const row of rows) {
		const list = rowsByName.get(row.name);
		if (list) list.push(row);
		else rowsByName.set(row.name, [row]);
	}
	for (const [name, named] of rowsByName) {
		named.sort(
			(a, b) =>
				a.createdAt.getTime() - b.createdAt.getTime() ||
				a._id.toString().localeCompare(b._id.toString())
		);
		// Numbers are the whole chat's, per name, as `numberedRows` gives them.
		const taken = pickAttachment(plans.whole, name);
		assignVersionNumbers(named, taken ? (taken.file.version ?? 1) : undefined);
		for (const row of sortByVersion(named)) {
			const entry: Entry = {
				version: {
					id: outputVersionId(row._id),
					fileId: "",
					name,
					mime: row.mime,
					size: row.size,
					contentKey: row.sha256,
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
			};
			for (const group of groupsOfRow(row)) group.entries.push(entry);
			addByName(name, entry);
		}
	}

	const files: Array<ConversationFile & { since: number }> = [];
	const sources = new Map<string, Source>();
	for (const group of groups.values()) {
		const visible = group.entries.filter((e) => e.onBranch);
		if (visible.length === 0) continue;
		const { name, paste } = group;
		const first = paste === undefined ? undefined : pastes.get(paste);
		const fileId = first ? pastedFileId(cid, first.sha256) : conversationFileId(cid, name);

		const produced = visible.filter((e) => !e.version.isAttachment);
		const attachments = visible.filter((e) => e.version.isAttachment);
		const planned = first
			? branchPlan.find((p) => p.file.type === "hash" && p.file.value === paste)
			: pickAttachment(branchPlan, name);
		// The attachment the name stands for, at its latest sending. Without one in the plan (the
		// same bytes were sent under another name first, or it is withheld) an attachment is
		// current only when nothing was produced.
		let candidate = attachments.filter((e) => e.version.contentKey === planned?.file.value).at(-1);
		const sentAt = candidate ? planned?.sentAt : undefined;
		if (!candidate && produced.length === 0) {
			candidate = attachments.filter((e) => !e.version.withheld).at(-1) ?? attachments.at(-1);
		}
		const picked = currentOfName(
			candidate && (sentAt ?? candidate.liveAt),
			produced.map((e) => e.liveAt)
		);
		const current = picked === "attachment" ? candidate : produced[picked];

		const versions = visible
			.map((entry) => {
				const source = basedOn(entry, byName);
				sources.set(entry.version.id, entry.source);
				return {
					...entry.version,
					fileId,
					current: entry === current,
					...(source ? { basedOn: source } : {}),
				};
			})
			.sort((a, b) => a.version - b.version);
		files.push({
			id: fileId,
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

/** The file with this id, or null when this chat (or the branch of `leafId`) has none. */
export async function findConversationFile(
	conversation: OwnedConversation,
	fileId: string,
	options: { leafId?: string } = {}
): Promise<ConversationFile | null> {
	if (!isFileId(fileId)) return null;
	const { files } = await buildIndex(conversation, options);
	return files.find((f) => f.id === fileId) ?? null;
}

async function locateVersion(
	conversation: OwnedConversation,
	versionId: string,
	options: { leafId?: string } = {}
) {
	if (!isVersionId(versionId)) return null;
	const { files, sources } = await buildIndex(conversation, options);
	for (const file of files) {
		const version = file.versions.find((v) => v.id === versionId);
		const source = sources.get(versionId);
		if (version && source) return { file, version, source };
	}
	return null;
}

/** The version with this id and its file, or null when this chat (or branch) has none. */
export async function findFileVersion(
	conversation: OwnedConversation,
	versionId: string,
	options: { leafId?: string } = {}
): Promise<{ file: ConversationFile; version: ConversationFileVersion } | null> {
	const found = await locateVersion(conversation, versionId, options);
	return found ? { file: found.file, version: found.version } : null;
}

/** A slice of a file's bytes, `end` inclusive and defaulting to the last byte. */
export type ByteRange = { start: number; end?: number };

export type OpenedVersion =
	| {
			status: "ok";
			name: string;
			mime: string;
			/** The whole file's size, also when a range was asked for. */
			size: number;
			stream: Readable;
			/** Set when only this slice was opened. */
			range?: { start: number; end: number };
	  }
	| { status: "bad_range" }
	| { status: "withheld"; message: string }
	| { status: "unavailable" };

/**
 * The bytes of a version, read by the same functions the download routes use (which check the
 * chat they belong to and refuse a withheld file). Null when this chat has no such version.
 * A range that starts past the end, or is not two byte positions in order, is `bad_range`.
 */
export async function openVersionBytes(
	conversation: OwnedConversation,
	versionId: string,
	options: { range?: ByteRange } = {}
): Promise<OpenedVersion | null> {
	const found = await locateVersion(conversation, versionId);
	return found ? openSource(conversation, found.version, found.source, options) : null;
}

/**
 * A version of one file and a way to open its bytes, from one reading of the chat; null when this
 * chat (or the branch of `leafId`) has no such version of that file.
 */
export async function findVersionContent(
	conversation: OwnedConversation,
	fileId: string,
	versionId: string,
	options: { leafId?: string } = {}
) {
	if (!isFileId(fileId) || !isVersionId(versionId)) return null;
	const { files, sources } = await buildIndex(conversation, options);
	const version = files.find((f) => f.id === fileId)?.versions.find((v) => v.id === versionId);
	const source = sources.get(versionId);
	if (!version || !source) return null;
	return {
		version,
		open: (opening: { range?: ByteRange } = {}) =>
			openSource(conversation, version, source, opening),
	};
}

async function openSource(
	conversation: OwnedConversation,
	version: ConversationFileVersion,
	source: Source,
	options: { range?: ByteRange }
): Promise<OpenedVersion> {
	const refused = (withheld: WithheldByPrivacy): OpenedVersion => ({
		status: "withheld",
		message: withheldMessage(withheld),
	});
	if (version.withheld) return refused(version.withheld);
	const { name, mime, contentKey } = version;
	const { range } = options;
	if (
		range &&
		!(
			Number.isSafeInteger(range.start) &&
			range.start >= 0 &&
			(range.end === undefined || (Number.isSafeInteger(range.end) && range.end >= range.start))
		)
	) {
		return { status: "bad_range" };
	}
	/** The range inside a file of `size` bytes; null when it starts past the end. */
	const within = (size: number) =>
		range && range.start < size
			? { start: range.start, end: Math.min(range.end ?? size - 1, size - 1) }
			: null;
	const opened = (size: number, stream: Readable, slice?: { start: number; end: number } | null) =>
		({
			status: "ok",
			name,
			mime,
			size,
			stream,
			...(slice ? { range: slice } : {}),
		}) as const;

	if (source.type === "inline") {
		const bytes = Buffer.from(source.base64, "base64");
		const slice = within(bytes.byteLength);
		if (range && !slice) return { status: "bad_range" };
		const served = slice ? bytes.subarray(slice.start, slice.end + 1) : bytes;
		return opened(bytes.byteLength, Readable.from([served]), slice);
	}
	try {
		if (source.type === "stored") {
			const header = range ? `bytes=${range.start}-${range.end ?? ""}` : undefined;
			const file = await openFile(contentKey, conversation._id, header);
			return opened(file.length, file.stream, file.range);
		}
		// A stored result's row knows its size.
		const slice = within(version.size ?? 0);
		if (range && !slice) return { status: "bad_range" };
		const file = await openDeliverable(conversation._id, contentKey, slice ?? undefined);
		return file ? opened(file.size, file.stream, slice) : { status: "unavailable" };
	} catch (err) {
		if (err instanceof WithheldDeliverableError) return refused(err.withheld);
		const status = (err as { status?: number }).status;
		if (status === 416) return { status: "bad_range" };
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
	fileId: string,
	options: { leafId?: string } = {}
): Promise<FileLockState | null> {
	const file = await findConversationFile(conversation, fileId, options);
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
