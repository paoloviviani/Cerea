/**
 * A save from the PDF viewer (ADR 0168): the browser made the bytes with pdf.js, the server checks
 * them and stores them as a version of the file, by the same rules as an Office editor save
 * (`execution/userVersion.ts`). `pdfNewsFor` and `pendingPdfEditsNote` are what the assistant is told.
 */
import { createHash } from "node:crypto";
import type { ObjectId } from "mongodb";
import type { CodeExecutionOutput } from "#lib/types/CodeExecutionOutput.ts";
import type { WithheldByPrivacy } from "#lib/types/Message.ts";
import { collections } from "#lib/server/database.ts";
import { MAX_FILE_BYTES } from "#lib/utils/execution/protocol.ts";
import {
	branchOf,
	isDuplicateKeyError,
	onBranch,
	type Branch,
} from "#lib/server/execution/fileVersions.ts";
import { downloadDeliverable } from "#lib/server/execution/deliverables.ts";
import {
	startedFrom,
	storeUserVersion,
	userRunKey,
	versionNumberOf,
} from "#lib/server/execution/userVersion.ts";
import { withPdfNameLock } from "#lib/server/execution/turnRows.ts";
import { downloadFile, statFile } from "#lib/server/files/downloadFile.ts";
import { listFileVersions } from "#lib/server/textGeneration/builtinTools/conversationFiles.ts";
import { logger } from "#lib/server/logger.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import { PDF_EDITOR_TOOL } from "#lib/utils/pdfEditorTool.ts";
import { inspectPdf } from "./inspect";
import { hasNonFinitePosition } from "./positions";

export type PdfSaveReason =
	| "signed"
	| "encrypted"
	| "not_pdf"
	| "bad_position"
	| "too_large"
	| "storage_full"
	| "base_missing"
	| "conflict";

/** Refused before the save is looked at: one at a time for each user. */
export const PDF_SAVE_RUNNING_REASON = "save_running";

export type PdfSaveResult =
	| { kind: "unchanged" }
	| {
			kind: "stored";
			/** The name the version is stored under, which the page opens. */
			name: string;
			version: number;
			sha256: string;
			supersededVersion?: number;
			update: { messageId: string; runKey: string; files: PersistedDeliverableRef[] };
	  }
	| { kind: "refused"; status: number; reason?: PdfSaveReason; message: string };

export const PDF_TOO_LARGE_MESSAGE = `A PDF of up to ${MAX_FILE_BYTES / (1024 * 1024)} MB can be saved.`;

const refused = (status: number, reason: PdfSaveReason, message: string): PdfSaveResult => ({
	kind: "refused",
	status,
	reason,
	message,
});

const BASE_MISSING = () =>
	refused(404, "base_missing", "The version this PDF was opened from is not available.");

export const PDF_BUSY_MESSAGE = "Too many PDFs are being saved. Try again in a moment.";

/** Who has a save in flight: one at a time each, so one person cannot hold every check and body. */
const saving = new Set<string>();

/** Runs `save` unless `locals`' user has one running; then answers `refuse()`. */
export async function oneSaveAtATime<T>(
	locals: App.Locals,
	save: () => Promise<T>,
	refuse: () => T
): Promise<T> {
	const owner = locals.user ? `user:${locals.user._id}` : `session:${locals.sessionId}`;
	if (saving.has(owner)) return refuse();
	saving.add(owner);
	try {
		return await save();
	} finally {
		saving.delete(owner);
	}
}

/** The same user's second save while the first is still running. */
export const PDF_SAVE_RUNNING_MESSAGE =
	"Another save of yours is still running. Wait a moment, then try again.";

const busy: PdfSaveResult = {
	kind: "refused",
	status: 429,
	message: PDF_BUSY_MESSAGE,
};

export const PDF_UNAVAILABLE_MESSAGE = "The PDF could not be checked. Try again in a moment.";

/** The check could not be run at all: nothing is known about the file. */
const unavailable: PdfSaveResult = {
	kind: "refused",
	status: 503,
	message: PDF_UNAVAILABLE_MESSAGE,
};

export interface PdfAttachmentStatus {
	/** These bytes are the newest version of the name, so they may be edited. */
	latest: boolean;
	/** The newest version: its number, and whether it is an attachment or a saved file. */
	version: number;
	origin: "attachment" | "output";
}

/**
 * Whether an attached PDF is still the newest version of its name on the branch `messageId` is
 * on (a later attachment or a saved or produced file may be): the page offers Edit only then.
 */
export async function pdfAttachmentStatus(
	conversationId: ObjectId,
	name: string,
	sha256: string,
	messageId: string
): Promise<PdfAttachmentStatus | null> {
	const branch = await branchOf(conversationId, messageId);
	const listing = await listFileVersions(conversationId, name, branch);
	const current = listing?.versions.find((v) => v.current);
	if (!current) return null;
	return { latest: current.sha256 === sha256, version: current.version, origin: current.origin };
}

/**
 * The bytes of the version `baseSha` of `name`, if the conversation has it and may read it: a
 * stored version, or ANY attachment of the name with these bytes, on whichever branch (another
 * may have been attached since, or sit on another branch).
 */
async function readBase(
	conversationId: ObjectId,
	name: string,
	baseSha: string
): Promise<{ bytes: Buffer; storedName: string; version?: number } | null> {
	const stored = (sha256: string) =>
		downloadDeliverable(conversationId, sha256).then(
			(file) => (file ? { bytes: file.buffer, storedName: name } : null),
			// Withheld by a privacy rule.
			() => null
		);
	const row = await collections.codeExecutionOutputs.findOne(
		{ conversationId, name, sha256: baseSha },
		{ projection: { sha256: 1 } }
	);
	if (row) return stored(row.sha256);
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { "messages.files": 1 } }
	);
	const attached = (conversation?.messages ?? [])
		.flatMap((message) => message.files ?? [])
		.filter(
			(file) => file.type === "hash" && file.value === baseSha && baseName(file.name) === name
		);
	if (attached.length > 0) {
		if (attached.some((file) => file.withheld)) return null;
		if (await withheldBytes(conversationId, baseSha)) return null;
		const file = await downloadFile(baseSha, conversationId, { raw: true }).catch(() => null);
		// An attachment's edit is stored under the attachment's own name, as the document tools do.
		return file?.bytes
			? { bytes: file.bytes, storedName: name, version: attached[0].version ?? 1 }
			: null;
	}
	// An assistant turn has since updated its version in place (ADR 0135): the hash the viewer
	// opened is one of that version's earlier ones, and its bytes are gone. The version as it is
	// now answers for it.
	const later = await collections.codeExecutionOutputs.findOne(
		{ conversationId, name, earlierShas: baseSha },
		{ projection: { sha256: 1 } }
	);
	return later ? stored(later.sha256) : null;
}

/** The name the store keeps for a file a run listed in a folder (`out/report.pdf`). */
export const baseName = (name: string) => name.slice(name.lastIndexOf("/") + 1);

/**
 * The answer a save got, when the same save (its `saveKey`) is sent again because that answer
 * never arrived: no second version of the same edit.
 */
async function alreadySaved(
	conversationId: ObjectId,
	name: string,
	baseSha: string,
	saveKey: string
): Promise<PdfSaveResult | null> {
	const row = await collections.codeExecutionOutputs.findOne({ conversationId, name, saveKey });
	if (!row) return null;
	const record = await collections.codeRunFiles.findOne({
		conversationId,
		runKey: userRunKey(PDF_EDITOR_TOOL, baseSha, row.sha256),
		fingerprint: row.sha256,
	});
	if (!record) return null;
	return {
		kind: "stored",
		name,
		version: await versionNumberOf(conversationId, name, row.sha256),
		sha256: row.sha256,
		...(row.supersededVersion ? { supersededVersion: row.supersededVersion } : {}),
		update: { messageId: record.messageId, runKey: record.runKey, files: record.files },
	};
}

/** Whether a privacy rule withheld these exact bytes anywhere in the conversation. */
async function withheldBytes(conversationId: ObjectId, sha256: string): Promise<boolean> {
	const row = await collections.codeExecutionOutputs.findOne(
		{ conversationId, sha256, withheld: { $exists: true } },
		{ projection: { _id: 1 } }
	);
	if (row) return true;
	return statFile(sha256, conversationId).then(
		() => false,
		(err: { status?: number }) => err?.status === 403
	);
}

/**
 * `branch` and the messages that follow `tip` while there is only one way to go: where the
 * conversation forks, which of the answers the user would be looking at cannot be told.
 */
export async function withLineBelow(
	conversationId: ObjectId,
	tip: string,
	branch: Branch | undefined
): Promise<Branch | undefined> {
	if (!branch) return undefined;
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { "messages.id": 1, "messages.ancestors": 1 } }
	);
	const children = new Map<string, string[]>();
	for (const message of conversation?.messages ?? []) {
		const parent = message.ancestors?.at(-1);
		if (parent) children.set(parent, [...(children.get(parent) ?? []), message.id]);
	}
	const line = new Set(branch);
	let next = children.get(tip);
	while (next?.length === 1 && !line.has(next[0])) {
		line.add(next[0]);
		next = children.get(next[0]);
	}
	return line;
}

export async function commitPdfSave(options: {
	conversationId: ObjectId;
	userId?: ObjectId;
	/** The answer the opened version is listed on. */
	messageId: string;
	/** The last answer of the branch the user is looking at. */
	leafId?: string;
	/** The browser's name for this one save: sent again when its answer was lost. */
	saveKey?: string;
	name: string;
	/** The version the viewer had open. */
	baseSha: string;
	bytes: Buffer;
	/** See `storeUserVersion`. */
	withheld?: WithheldByPrivacy;
	appSave?: NonNullable<CodeExecutionOutput["appSaves"]>[number];
}): Promise<PdfSaveResult> {
	const { conversationId, userId, messageId, leafId, saveKey, baseSha, bytes } = options;
	const name = baseName(options.name);
	if (bytes.byteLength > MAX_FILE_BYTES) {
		return refused(413, "too_large", PDF_TOO_LARGE_MESSAGE);
	}
	if (saveKey) {
		const before = await alreadySaved(conversationId, name, baseSha, saveKey);
		if (before) return before;
	}
	const base = await readBase(conversationId, name, baseSha);
	if (!base) return BASE_MISSING();

	const before = await inspectPdf(base.bytes);
	if (!before.ok) {
		if (before.reason === "unavailable") return unavailable;
		return before.reason === "busy"
			? busy
			: refused(400, "not_pdf", "This file cannot be read as a PDF, so it cannot be edited.");
	}
	if (before.signed) return refused(400, "signed", "A digitally signed PDF cannot be edited.");
	if (before.encrypted) return refused(400, "encrypted", "An encrypted PDF cannot be edited.");

	const after = await inspectPdf(bytes);
	if (!after.ok) {
		if (after.reason === "unavailable") return unavailable;
		return after.reason === "busy"
			? busy
			: refused(400, "not_pdf", "What was sent is not a readable PDF.");
	}
	if (after.signed) return refused(400, "signed", "A digitally signed PDF cannot be saved.");
	if (after.encrypted) return refused(400, "encrypted", "An encrypted PDF cannot be saved.");
	// Only what this save appended (pdf.js writes incrementally): a file that already held such a
	// number can still be edited.
	const appended = bytes.subarray(0, base.bytes.length).equals(base.bytes);
	if (hasNonFinitePosition(appended ? bytes.subarray(base.bytes.length) : bytes)) {
		logger.warn(
			{ conversationId: conversationId.toString(), name },
			"[pdf-edit] a save with a position that is not a number was refused"
		);
		return refused(400, "bad_position", "Something added to the page has no valid position.");
	}

	const sha256 = createHash("sha256").update(bytes).digest("hex");
	if (sha256 === baseSha) return { kind: "unchanged" };
	if (await withheldBytes(conversationId, sha256)) return BASE_MISSING();

	const storedName = base.storedName;
	// What the user sees: the branch they are looking at, when the opened version is on it, else
	// that version's own. A version another branch made is neither newer nor a place to save to.
	const leaf = leafId ? await branchOf(conversationId, leafId) : undefined;
	const onLeaf = leaf?.has(messageId) ? leaf : undefined;
	const tip = onLeaf && leafId ? leafId : messageId;
	const upToTip = onLeaf ?? (await branchOf(conversationId, messageId));
	return withPdfNameLock(conversationId, storedName, async (): Promise<PdfSaveResult> => {
		// A page that is behind (or names no leaf) does not know of the later answers on its line.
		const branch = await withLineBelow(conversationId, tip, upToTip);
		// The newest version of the name on this branch, whether an attachment or a stored file.
		const listing = await listFileVersions(conversationId, storedName, branch);
		const current = listing?.versions.find((v) => v.current);
		if (current?.sha256 === sha256) return { kind: "unchanged" };
		const stale = current && current.sha256 !== baseSha ? current : undefined;
		const { basedOnVersion, supersededVersion, note } = await startedFrom(
			conversationId,
			storedName,
			baseSha,
			stale?.sha256,
			{ base: base.version, newest: stale?.version }
		);
		// Listed after the version it did not see: on that version's message.
		const newestRow = stale
			? await collections.codeExecutionOutputs.findOne(
					{ conversationId, name: storedName, sha256: stale.sha256 },
					{ projection: { messageIds: 1 } }
				)
			: null;
		const placeOn =
			newestRow?.messageIds?.filter((id) => !branch || branch.has(id)).at(-1) ?? messageId;
		let stored: Awaited<ReturnType<typeof storeUserVersion>>;
		try {
			stored = await storeUserVersion({
				conversationId,
				userId,
				name: storedName,
				mime: "application/pdf",
				bytes,
				baseSha,
				tool: PDF_EDITOR_TOOL,
				summary: `Edited in the PDF viewer${note}`,
				messageId: placeOn,
				withheld: options.withheld,
				appSave: options.appSave,
				rowFields: {
					basedOnVersion,
					...(saveKey ? { saveKey } : {}),
					...(stale && supersededVersion
						? { supersededSha256: stale.sha256, supersededVersion }
						: {}),
				},
			});
		} catch (err) {
			if (!isDuplicateKeyError(err)) throw err;
			return refused(409, "conflict", "The file changed while it was being saved. Try again.");
		}
		if (!stored.ok) {
			return refused(
				stored.status,
				"storage_full",
				"This chat has reached its limit for saved files."
			);
		}
		if (stored.existing) {
			// An earlier version the user came back to is theirs now: a turn that made it must not
			// update it in place any more.
			await collections.codeExecutionOutputs.updateOne(
				{ conversationId, name: storedName, sha256 },
				{ $unset: { turnMessageId: "" }, ...(saveKey ? { $set: { saveKey } } : {}) }
			);
		}
		const version = await versionNumberOf(conversationId, storedName, sha256);
		logger.info(
			{
				conversationId: conversationId.toString(),
				name: storedName,
				version,
				conflict: !!supersededVersion,
			},
			"pdf_editor_version_saved"
		);
		return {
			kind: "stored",
			name: storedName,
			version,
			sha256,
			...(supersededVersion ? { supersededVersion } : {}),
			update: { messageId: stored.messageId, runKey: stored.runKey, files: [stored.ref] },
		};
	});
}

const unseenSaves = (conversationId: ObjectId, name?: string) =>
	collections.codeExecutionOutputs
		.find({
			conversationId,
			...(name ? { name } : {}),
			tool: PDF_EDITOR_TOOL,
			modelSeen: { $ne: true },
		})
		.sort({ version: -1, createdAt: -1 })
		.limit(50)
		.toArray();

/**
 * What the assistant should be told about a PDF it is about to read (the version `sha256`): the
 * user's saves on this branch it has not read yet. As `editorNewsFor` for Office files, the news
 * is used up only when `markSeen` is called, once the result is on its way.
 */
export async function pdfNewsFor(
	conversationId: ObjectId,
	name: string,
	sha256: string,
	branch?: Branch
): Promise<{ text: string; markSeen: () => Promise<void> } | null> {
	const unseen = (await unseenSaves(conversationId, name)).filter((row) => onBranch(row, branch));
	if (unseen.length === 0) return null;
	const read = await collections.codeExecutionOutputs.findOne(
		{ conversationId, name, sha256 },
		{ projection: { version: 1, derivedFromSha256: 1 } }
	);
	// The version read is the user's save, or one made straight from it.
	const row = unseen.find((r) => r.sha256 === sha256 || r.sha256 === read?.derivedFromSha256);
	const parts: string[] = [];
	if (row) {
		const rebased = !!row.supersededVersion && row.supersededVersion === row.basedOnVersion;
		parts.push(
			`The user edited this PDF in the PDF viewer (version ${row.version ?? "?"}` +
				(row.basedOnVersion
					? rebased
						? `, started from version ${row.basedOnVersion} before your turn changed it`
						: `, started from version ${row.basedOnVersion}`
					: "") +
				"): notes (highlights, text, drawings, comments) and form values. Text you were given " +
				"earlier does not include them; what you read below is from the edited file, and " +
				"doc_outline lists the notes."
		);
		if (row.supersededVersion) {
			parts.push(
				`It does not contain the changes of version ${row.supersededVersion}, which ${rebased ? "your turn made" : "was written"} while the user was editing; that version is kept. ` +
					`Read it with version ${row.supersededVersion} and bring over what is still wanted, or ask the user which to keep.`
			);
		}
	} else {
		const newest = unseen[0];
		parts.push(
			`The user saved version ${newest.version ?? "?"} of this PDF in the PDF viewer, with their notes or form values, and you have not read it. ` +
				`What you read below is another version and may not include them: read version ${newest.version ?? "?"} with doc_outline.`
		);
	}
	// Only what was told in full is used up: a save the assistant was only pointed to stays news.
	const told = row ? unseen.filter((r) => (r.version ?? 0) <= (row.version ?? 0)) : [];
	return {
		text: parts.join(" "),
		markSeen: async () => {
			if (told.length === 0) return;
			await collections.codeExecutionOutputs.updateMany(
				{ _id: { $in: told.map((r) => r._id) } },
				{ $set: { modelSeen: true } }
			);
		},
	};
}

/**
 * A line for the turn when the user saved a PDF the assistant has not read since: the text of an
 * attached PDF is already in the conversation, without the notes, so nothing else would tell it to
 * look. It rides on the latest user message, for the model only.
 *
 * With a tool that reads PDFs (`readWith`), it repeats until that tool has read the file. Without
 * one (a model without tools, no document service) the model is told once that it cannot read what
 * the user saved; a later turn that does have the tool is still told to read it.
 */
export async function pendingPdfEditsNote(
	conversationId: ObjectId,
	branch: Branch | undefined,
	readWith: string | null
): Promise<string | null> {
	const rows = (await unseenSaves(conversationId)).filter(
		(row) => onBranch(row, branch) && (readWith !== null || !row.modelToldUnreadable)
	);
	const newest = new Map<string, number | undefined>();
	for (const row of rows) if (!newest.has(row.name)) newest.set(row.name, row.version);
	if (newest.size === 0) return null;
	const files = [...newest]
		.slice(0, 5)
		.map(([name, version]) => `${JSON.stringify(name)} (version ${version ?? "?"})`)
		.join(", ");
	if (readWith === null) {
		await collections.codeExecutionOutputs.updateMany(
			{ _id: { $in: rows.map((row) => row._id) } },
			{ $set: { modelToldUnreadable: true } }
		);
		return (
			`The user saved notes or form values in ${files} in the PDF viewer. You have no tool here ` +
			"that reads them, and they are not in any text of the file you already have: say so if " +
			"the question concerns them."
		);
	}
	return (
		`The user edited ${files} in the PDF viewer and you have not read the edited version. ` +
		"Their notes and form values are not in any text of the file you already have: read its latest " +
		`version (${readWith}) when the question concerns it.`
	);
}
