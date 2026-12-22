/**
 * A save from the PDF viewer (ADR 0168): the browser made the bytes with pdf.js, the server checks
 * them and stores them as a version of the file, by the same rules as an Office editor save
 * (`execution/userVersion.ts`). `pdfNewsFor` and `pendingPdfEditsNote` are what the assistant is told.
 */
import { createHash } from "node:crypto";
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { MAX_FILE_BYTES } from "#lib/utils/execution/protocol.ts";
import { branchOf, onBranch, type Branch } from "#lib/server/execution/fileVersions.ts";
import {
	startedFrom,
	storeUserVersion,
	versionNumberOf,
} from "#lib/server/execution/userVersion.ts";
import { isDuplicateKeyError } from "#lib/server/execution/fileVersions.ts";
import { withPdfNameLock } from "#lib/server/execution/turnRows.ts";
import { statFile } from "#lib/server/files/downloadFile.ts";
import {
	findConversationFile,
	listFileVersions,
} from "#lib/server/textGeneration/builtinTools/conversationFiles.ts";
import { logger } from "#lib/server/logger.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import { PDF_EDITOR_TOOL } from "#lib/utils/pdfEditorTool.ts";
import { inspectPdf } from "./inspect";

export type PdfSaveReason =
	"signed" | "encrypted" | "not_pdf" | "too_large" | "base_missing" | "conflict";

export type PdfSaveResult =
	| { kind: "unchanged" }
	| {
			kind: "stored";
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

const busy: PdfSaveResult = {
	kind: "refused",
	status: 429,
	message: "Too many PDFs are being saved. Try again in a moment.",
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

/** The bytes of the version `baseSha` of `name`, if the conversation has it and may read it. */
async function readBase(
	conversationId: ObjectId,
	name: string,
	baseSha: string
): Promise<{ bytes: Buffer; storedName: string } | null> {
	const listing = await listFileVersions(conversationId, name);
	if (!listing) return null;
	let version = listing.versions.find((v) => v.sha256 === baseSha);
	if (!version) {
		// An assistant turn has since updated its version in place (ADR 0135): the hash the viewer
		// opened is one of that version's earlier ones, and its bytes are gone. The version as it is
		// now answers for it.
		const row = await collections.codeExecutionOutputs.findOne(
			{ conversationId, name, earlierShas: baseSha },
			{ projection: { sha256: 1 } }
		);
		version = row ? listing.versions.find((v) => v.sha256 === row.sha256) : undefined;
	}
	if (!version) return null;
	// The same reader as the file tools: a file a privacy rule withheld is refused there.
	const file = await findConversationFile(conversationId, name, { version: version.version });
	if (!file.ok) return null;
	// An attachment's edit is stored under the attachment's own name, as the document tools do.
	const storedName = file.origin === "attachment" ? (file.name.split("/").pop() ?? name) : name;
	return { bytes: file.bytes, storedName };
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

export async function commitPdfSave(options: {
	conversationId: ObjectId;
	userId?: ObjectId;
	messageId: string;
	name: string;
	/** The version the viewer had open. */
	baseSha: string;
	bytes: Buffer;
}): Promise<PdfSaveResult> {
	const { conversationId, userId, messageId, name, baseSha, bytes } = options;
	if (bytes.byteLength > MAX_FILE_BYTES) {
		return refused(413, "too_large", PDF_TOO_LARGE_MESSAGE);
	}
	const base = await readBase(conversationId, name, baseSha);
	if (!base) return BASE_MISSING();

	const before = await inspectPdf(base.bytes);
	if (!before.ok) {
		return before.reason === "busy"
			? busy
			: refused(400, "not_pdf", "This file cannot be read as a PDF, so it cannot be edited.");
	}
	if (before.signed) return refused(400, "signed", "A digitally signed PDF cannot be edited.");
	if (before.encrypted) return refused(400, "encrypted", "An encrypted PDF cannot be edited.");

	const after = await inspectPdf(bytes);
	if (!after.ok) {
		return after.reason === "busy"
			? busy
			: refused(400, "not_pdf", "What was sent is not a readable PDF.");
	}
	if (after.signed) return refused(400, "signed", "A digitally signed PDF cannot be saved.");
	if (after.encrypted) return refused(400, "encrypted", "An encrypted PDF cannot be saved.");

	const sha256 = createHash("sha256").update(bytes).digest("hex");
	if (sha256 === baseSha) return { kind: "unchanged" };
	if (await withheldBytes(conversationId, sha256)) return BASE_MISSING();

	const storedName = base.storedName;
	return withPdfNameLock(conversationId, storedName, async (): Promise<PdfSaveResult> => {
		// The newest version of the name, whether an attachment or a stored file.
		const listing = await listFileVersions(conversationId, storedName);
		const current = listing?.versions.find((v) => v.current);
		if (current?.sha256 === sha256) return { kind: "unchanged" };
		const stale = current && current.sha256 !== baseSha ? current : undefined;
		const { basedOnVersion, supersededVersion, note } = await startedFrom(
			conversationId,
			storedName,
			baseSha,
			stale?.sha256
		);
		// Listed after the version it did not see: on that version's message.
		const newestRow = stale
			? await collections.codeExecutionOutputs.findOne(
					{ conversationId, name: storedName, sha256: stale.sha256 },
					{ projection: { messageIds: 1 } }
				)
			: null;
		const placeOn = newestRow?.messageIds?.at(-1) ?? messageId;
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
				rowFields: {
					basedOnVersion,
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
				"too_large",
				"This chat has reached its limit for saved files. Download the PDF to keep your changes."
			);
		}
		if (stored.existing) {
			// An earlier version the user came back to is theirs now: a turn that made it must not
			// update it in place any more.
			await collections.codeExecutionOutputs.updateOne(
				{ conversationId, name: storedName, sha256 },
				{ $unset: { turnMessageId: "" } }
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
 * user's saves it has not read yet. As `editorNewsFor` for Office files, the news is used up only
 * when `markSeen` is called, once the result is on its way.
 */
export async function pdfNewsFor(
	conversationId: ObjectId,
	name: string,
	sha256: string
): Promise<{ text: string; markSeen: () => Promise<void> } | null> {
	const unseen = await unseenSaves(conversationId, name);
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
 * look. It rides on the latest user message, for the model only, until a tool reads the file.
 */
export async function pendingPdfEditsNote(
	conversationId: ObjectId,
	branch?: Branch
): Promise<string | null> {
	const rows = (await unseenSaves(conversationId)).filter((row) => onBranch(row, branch));
	const newest = new Map<string, number | undefined>();
	for (const row of rows) if (!newest.has(row.name)) newest.set(row.name, row.version);
	if (newest.size === 0) return null;
	const files = [...newest]
		.slice(0, 5)
		.map(([name, version]) => `${JSON.stringify(name)} (version ${version ?? "?"})`);
	return (
		`The user edited ${files.join(", ")} in the PDF viewer and you have not read the edited version. ` +
		"Their notes and form values are not in any text of the file you already have: read its latest " +
		"version (doc_outline) when the question concerns it."
	);
}
