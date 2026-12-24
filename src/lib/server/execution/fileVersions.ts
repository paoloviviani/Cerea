import { collections } from "#lib/server/database.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { MessageFile } from "#lib/types/Message.ts";
import {
	attachmentIsMounted,
	planAttachments,
	type PlannedAttachment,
} from "#lib/utils/execution/attachmentNames.ts";

/** Mongo's duplicate-key error: a unique index refused the write. */
export function isDuplicateKeyError(err: unknown): boolean {
	return (err as { code?: number } | null | undefined)?.code === 11000;
}

/**
 * The message ids of one branch of the conversation tree: the message and its ancestors. A
 * conversation whose messages are edited and re-sent keeps both branches; a file version
 * counts on a turn only when the message that made it is on the turn's branch.
 */
export type Branch = ReadonlySet<string>;

/**
 * The branch a message belongs to (itself and its ancestors), or undefined when it cannot be
 * told (no message id, a legacy conversation with no tree, a message not saved yet): then
 * nothing is filtered, which is how a linear conversation always behaved.
 */
export async function branchOf(
	conversationId: Conversation["_id"],
	messageId: string | undefined
): Promise<Branch | undefined> {
	if (!messageId) return undefined;
	try {
		const conversation = await collections.conversations.findOne(
			{ _id: conversationId },
			{ projection: { messages: { $elemMatch: { id: messageId } } } }
		);
		const message = conversation?.messages?.[0];
		if (!message?.ancestors) return undefined;
		return new Set([...message.ancestors, message.id]);
	} catch {
		return undefined;
	}
}

/**
 * The branch of the assistant message a generation writes into (the server stamps `generationId` on it),
 * for a page that still holds that message under a client-minted id; undefined when no message carries it.
 */
export async function branchOfGeneration(
	conversationId: Conversation["_id"],
	generationId: string | undefined
): Promise<Branch | undefined> {
	if (!generationId) return undefined;
	try {
		const conversation = await collections.conversations.findOne(
			{ _id: conversationId },
			{ projection: { messages: { $elemMatch: { generationId } } } }
		);
		const message = conversation?.messages?.[0];
		if (!message?.ancestors) return undefined;
		return new Set([...message.ancestors, message.id]);
	} catch {
		return undefined;
	}
}

/** Whether a stored version counts on a branch: no known producer, or a producer on the branch. */
export function onBranch(row: { messageIds?: string[] }, branch: Branch | undefined): boolean {
	if (!branch || !row.messageIds || row.messageIds.length === 0) return true;
	return row.messageIds.some((id) => branch.has(id));
}

/**
 * The attachment of a conversation a name stands for, if there is one, and
 * when it was sent: the NEWEST attachment of that name, so a re-uploaded file
 * — numbered at upload as a later version of the name — is the one the
 * version list and the tools see, not the superseded first upload.
 */
export async function attachmentNamed(
	conversationId: Conversation["_id"],
	wanted: string,
	branch?: Branch,
	/**
	 * Answer to the sandbox's mount name (`/mnt/data/<name>`) before the uploaded name: two uploads
	 * called x.svg are mounted as `x.svg` and `x (2).svg`. The document tools keep the older
	 * reading, where a re-upload of a name supersedes the first one.
	 */
	exactMountName = false
): Promise<{ planned: PlannedAttachment; at: Date } | undefined> {
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { messages: 1, createdAt: 1 } }
	);
	// Only the messages of the branch send files to it: an attachment of another branch is not here.
	const messages = (conversation?.messages ?? []).filter(
		(message) => !branch || branch.has(message.id)
	);
	const fallback = conversation?.createdAt ?? new Date(0);
	const planned = pickAttachment(planSentAttachments(messages, fallback), wanted, exactMountName);
	if (!planned) return undefined;
	// When it was sent: the timestamp of the (last) message that carries it, the
	// conversation's when the message carries none — the old reading, which
	// keeps a message without a timestamp no newer than the produced rows.
	return { planned, at: new Date(planned.sentAt ?? fallback.getTime()) };
}

/**
 * The mount plan of these messages' files. Each file knows when it was sent, so the same content
 * attached again later is current from its LAST sending (the plan keeps the one mount, with the
 * latest time).
 */
export function planSentAttachments(
	messages: ReadonlyArray<{ files?: MessageFile[]; createdAt?: Date }>,
	fallback: Date
): PlannedAttachment[] {
	const files: Array<MessageFile & { sentAt: number }> = messages.flatMap((message) =>
		(message.files ?? []).map((file) => ({
			...file,
			sentAt: (message.createdAt ?? fallback).getTime(),
		}))
	);
	return planAttachments(files);
}

/** The stored attachment of a plan that a name stands for, if there is one. */
export function pickAttachment(
	plan: readonly PlannedAttachment[],
	wanted: string,
	exactMountName = false
): PlannedAttachment | undefined {
	// The plan lists files in message order, so the last match is the newest
	// (Array.findLast needs ES2023; this code compiles for ES2018).
	let planned: PlannedAttachment | undefined;
	let byUploadedName: PlannedAttachment | undefined;
	for (const entry of plan) {
		if (entry.file.type !== "hash") continue;
		if (exactMountName && entry.name === wanted) planned = entry;
		else if (entry.name === wanted || entry.file.name === wanted) byUploadedName = entry;
	}
	return planned ?? byUploadedName;
}

/**
 * The privacy rule that withheld an attachment of this name, if there is one:
 * such a file is not planned (so never mounted or read), and the tools say why
 * instead of "no such file".
 */
export async function withheldAttachmentNamed(
	conversationId: Conversation["_id"],
	wanted: string
): Promise<NonNullable<MessageFile["withheld"]> | undefined> {
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { messages: 1 } }
	);
	for (const message of conversation?.messages ?? []) {
		for (const file of message.files ?? []) {
			if (file.withheld && file.type === "hash" && file.name === wanted) return file.withheld;
		}
	}
	return undefined;
}

/**
 * Number, in place, the rows of one name that have no number yet (`rows` in the order they
 * were made). The attachment of the name counts as taken, at the number it was given at
 * upload (1 when it carries none: the first version of its name).
 */
export function assignVersionNumbers(
	rows: Array<{ version?: number }>,
	attachmentNumber: number | undefined
): void {
	const taken = new Set(rows.flatMap((row) => (row.version === undefined ? [] : [row.version])));
	if (attachmentNumber !== undefined) taken.add(attachmentNumber);
	let next = 1;
	for (const row of rows) {
		if (row.version !== undefined) continue;
		while (taken.has(next)) next += 1;
		row.version = next;
		taken.add(next);
	}
}

/** Rows of one name in version order. */
export function sortByVersion<T extends { version?: number; createdAt: Date }>(rows: T[]): T[] {
	return rows.sort(
		(a, b) => (a.version ?? 0) - (b.version ?? 0) || a.createdAt.getTime() - b.createdAt.getTime()
	);
}

/**
 * Which entry a plain name resolves to: the attachment, or one of the stored rows (their index
 * in `rowLiveAt`, -1 for none). Among rows the one that became current last wins (a tie goes to
 * the later row); the attachment wins only when sent strictly later (`attachmentIsMounted`).
 */
export function currentOfName(
	attachmentSentAt: number | undefined,
	rowLiveAt: readonly number[]
): "attachment" | number {
	let newest = -1;
	for (let i = 0; i < rowLiveAt.length; i += 1) {
		if (newest < 0 || rowLiveAt[i] >= rowLiveAt[newest]) newest = i;
	}
	return attachmentSentAt !== undefined &&
		attachmentIsMounted(attachmentSentAt, newest >= 0 ? rowLiveAt[newest] : undefined)
		? "attachment"
		: newest;
}

/**
 * Give every stored row of a name its version number, once. Rows made before
 * numbers were stored get theirs by position (attachment = 1, then the rows in
 * the order they were made) and keep it from then on, so deleting an old row
 * never renumbers a later one. Returns the rows in version order.
 */
export async function numberedRows(conversationId: Conversation["_id"], name: string) {
	const rows = await collections.codeExecutionOutputs
		.find({ conversationId, name })
		.sort({ createdAt: 1, _id: 1 })
		.toArray();
	const missing = rows.filter((row) => row.version === undefined);
	if (missing.length > 0) {
		const attachment = await attachmentNamed(conversationId, name);
		assignVersionNumbers(rows, attachment ? (attachment.planned.file.version ?? 1) : undefined);
		for (const row of missing) {
			await collections.codeExecutionOutputs
				.updateOne(
					{ _id: row._id, version: { $exists: false } },
					{ $set: { version: row.version } }
				)
				.catch((err) => {
					// Another process numbering these same rows concurrently took the
					// number first (the unique index refused the write). The row keeps
					// no number; the next pass numbers it past the one that won.
					if (!isDuplicateKeyError(err)) throw err;
				});
		}
	}
	return sortByVersion(rows);
}

/**
 * The next version number of a name: one past the highest number taken — by a
 * stored row, or by the attachment of that name, which was given the next free
 * number at upload when the name already had versions.
 */
export async function nextVersionNumber(
	conversationId: Conversation["_id"],
	name: string
): Promise<number> {
	const rows = await numberedRows(conversationId, name);
	const attachment = await attachmentNamed(conversationId, name);
	let highest = attachment ? (attachment.planned.file.version ?? 1) : 0;
	for (const row of rows) highest = Math.max(highest, row.version ?? 0);
	return highest + 1;
}

/** How many of an app's saves a version remembers, for their repeats. */
export const APP_SAVES_KEPT = 20;
