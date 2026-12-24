/**
 * A new version of a chat file from bytes an app uploaded (ADR 0169 section 11). Stored by the
 * functions the editors' saves use (`execution/userVersion.ts`, and the PDF viewer's checks in
 * `pdfEditor/save.ts`): it never overwrites, never joins an assistant turn's version, and leaves
 * what it did not see in the list.
 */
import { createHash } from "node:crypto";
import type { ObjectId } from "mongodb";
import type { WithheldByPrivacy } from "#lib/types/Message.ts";
import { fileTypeFromBuffer } from "file-type";
import { collections } from "#lib/server/database.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import {
	snapshotWorking,
	workingAhead,
	adoptSnapshot,
} from "#lib/server/documents/live/liveDocument.ts";
import { getLive } from "#lib/server/documents/live/liveDocumentStore.ts";
import { requestSnapshot } from "#lib/server/euroOffice/commandService.ts";
import { officeExtension } from "#lib/server/euroOffice/kinds.ts";
import { inspectOoxml } from "#lib/server/euroOffice/ooxml.ts";
import { latestVersionOf } from "#lib/server/euroOffice/store.ts";
import { withholdDeliverable } from "#lib/server/execution/deliverables.ts";
import { APP_SAVES_KEPT, isDuplicateKeyError } from "#lib/server/execution/fileVersions.ts";
import { withTurnLock } from "#lib/server/execution/turnRows.ts";
import { startedFrom, storeUserVersion } from "#lib/server/execution/userVersion.ts";
import {
	PDF_SAVE_RUNNING_MESSAGE,
	commitPdfSave,
	oneSaveAtATime,
	withLineBelow,
	type PdfSaveResult,
} from "#lib/server/pdfEditor/save.ts";
import { findUpload, takeUploadBytes, confirmUploads } from "#lib/server/uploads/userUploads.ts";
import { MAX_ATTACHMENT_BYTES, maxAttachmentBytesFor } from "#lib/constants/mime.ts";
import { APP_EDIT_TOOL } from "#lib/utils/appEditTool.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import { classifyUpload } from "./classifyUpload";
import {
	findConversationFile,
	findVersionContent,
	listConversationFiles,
	lockStateFor,
	type ConversationFile,
	type ConversationFileVersion,
} from "./conversationFiles";
import { extractDocument, isExtractableDocument } from "./extractDocument";
import { outputVersionId } from "./fileIds";
import { withheldMessage } from "./downloadFile";
import { withholdStoredFile } from "./withholdRefusedImages";
import { userDocumentReader } from "./userReader";

type Conversation = { _id: ObjectId };

export interface NewVersionInput {
	uploadId: string;
	baseVersionId: string;
	baseContentKey: string;
	leafId: string;
	requestId: string;
}

export interface NewVersionResult {
	fileId: string;
	version: ConversationFileVersion;
	/** The upload held nothing the file does not have: no version was made. */
	unchanged: boolean;
	/** The newer version this save does not contain. */
	supersededVersionId: string | null;
	/** The listing on an answer that the web interface's file cards are drawn from. */
	record: { messageId: string; runKey: string; files: PersistedDeliverableRef[] } | null;
}

const PASTE_MIME = "application/vnd.chatui.clipboard";

const noFile = () => new ApiProblem("not_found", "There is no such file in this chat.");
const noVersion = () => new ApiProblem("not_found", "There is no such version of this file.");

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

interface Place {
	/** The last message of the branch the user is looking at. */
	tip: string;
	/** The answer the version is listed on. */
	answer: (of: string | null) => string;
}

/** Where on the branch of `leafId` a version goes: the web lists versions on answers only. */
async function placeOn(conversationId: ObjectId, leafId: string): Promise<Place> {
	const found = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { "messages.id": 1, "messages.from": 1, "messages.ancestors": 1 } }
	);
	const messages = found?.messages ?? [];
	const leaf = messages.find((m) => m.id === leafId);
	if (!leaf) throw new ApiProblem("not_found", "There is no such message in this chat.");
	const branch = await withLineBelow(
		conversationId,
		leafId,
		new Set([...(leaf.ancestors ?? []), leafId])
	);
	const line = messages.filter((m) => branch?.has(m.id));
	line.sort((a, b) => (a.ancestors?.length ?? 0) - (b.ancestors?.length ?? 0));
	const tip = line.at(-1)?.id ?? leafId;
	const answers = line.filter((m) => m.from === "assistant");
	return {
		tip,
		answer: (of) => {
			const from = line.findIndex((m) => m.id === of);
			const after = from < 0 ? undefined : line.slice(from).find((m) => m.from === "assistant");
			return after?.id ?? answers.at(-1)?.id ?? tip;
		},
	};
}

/** The version a save made or found, as the answer to the request that made it. */
async function answerFor(
	conversation: Conversation,
	fileId: string,
	leafId: string,
	rowId: ObjectId,
	supersededVersionId: string | null
): Promise<NewVersionResult> {
	const id = outputVersionId(rowId);
	const onBranch = await findConversationFile(conversation, fileId, { leafId });
	const file = onBranch?.versions.some((v) => v.id === id)
		? onBranch
		: await findConversationFile(conversation, fileId);
	const version = file?.versions.find((v) => v.id === id);
	if (!file || !version) throw noVersion();
	const record = await collections.codeRunFiles.findOne({
		conversationId: conversation._id,
		fingerprint: version.contentKey,
	});
	return {
		fileId,
		version,
		unchanged: false,
		supersededVersionId,
		record: record
			? { messageId: record.messageId, runKey: record.runKey, files: record.files }
			: null,
	};
}

const unchanged = (fileId: string, version: ConversationFileVersion): NewVersionResult => ({
	fileId,
	version,
	unchanged: true,
	supersededVersionId: null,
	record: null,
});

/** Who the uploads belong to: the user, or the web's visitor where there is no sign-in. */
export function uploadOwner(locals: App.Locals) {
	const owner = locals.user?._id ?? (isWebSession(locals) ? locals.sessionId : undefined);
	if (!owner) throw new ApiProblem("unauthenticated", "Sign in to send files.");
	return owner;
}

/** The answer a save with this id got, or null. The same id for other bytes is refused. */
async function repeatOf(
	locals: App.Locals,
	conversation: Conversation,
	file: ConversationFile,
	input: NewVersionInput
): Promise<NewVersionResult | null> {
	const row = await collections.codeExecutionOutputs.findOne(
		{ conversationId: conversation._id, name: file.name, "appSaves.key": input.requestId },
		{ projection: { appSaves: 1, supersededSha256: 1 } }
	);
	const save = row?.appSaves?.find((s) => s.key === input.requestId);
	if (!row || !save) return null;
	const owner = uploadOwner(locals);
	// The upload may be gone by now; while it is there, it must be the same bytes.
	const upload = await findUpload(owner, input.uploadId).catch(() => null);
	if (upload?.upload.sha256 && upload.upload.sha256 !== save.upload) {
		throw new ApiProblem("id_in_use", "Another file was saved with this id.");
	}
	// The first call may have stopped between storing the version and keeping its upload.
	if (upload) {
		await confirmUploads(owner, [input.uploadId], conversation._id, claimKeyOf(input));
	}
	let superseded = save.supersededVersionId;
	if (superseded === undefined) {
		const now = await findConversationFile(conversation, file.id);
		superseded = versionOf(now, row.supersededSha256, outputVersionId(row._id));
	}
	const answer = await answerFor(conversation, file.id, input.leafId, row._id, superseded);
	return save.unchanged ? unchanged(file.id, answer.version) : answer;
}

/** The newest version with this content, other than `not`. */
const versionOf = (file: ConversationFile | null, contentKey: string | undefined, not: string) =>
	(contentKey &&
		file?.versions.filter((v) => v.contentKey === contentKey && v.id !== not).at(-1)?.id) ||
	null;

const claimKeyOf = (input: NewVersionInput) => `file-version:${input.requestId}`;

/** The type of these bytes under the file's name: what an upload of them would be taken as. */
async function typeOf(name: string, declared: string, bytes: Uint8Array) {
	const classified = await classifyUpload(name, declared, bytes);
	if (classified.kind === "unsupported") {
		return {
			kind: classified.kind,
			mime: (await fileTypeFromBuffer(bytes))?.mime ?? "application/octet-stream",
			bytes: undefined,
		};
	}
	return {
		kind: classified.kind,
		mime: classified.mime,
		bytes: classified.kind === "text" ? classified.bytes : undefined,
	};
}

async function readBase(
	conversation: Conversation,
	fileId: string,
	versionId: string,
	leafId: string
): Promise<Buffer> {
	const found = await findVersionContent(conversation, fileId, versionId, { leafId });
	const opened = await found?.open();
	if (opened?.status === "withheld") throw new ApiProblem("file_withheld", opened.message);
	if (opened?.status !== "ok")
		throw new ApiProblem("gone", "That version has no content any more.");
	const pieces: Buffer[] = [];
	for await (const piece of opened.stream) pieces.push(Buffer.from(piece));
	return Buffer.concat(pieces);
}

const PDF_PROBLEMS = {
	signed: "conflict",
	encrypted: "conflict",
	not_pdf: "unsupported_file_type",
	bad_position: "invalid_request",
	too_large: "file_too_large",
	storage_full: "limit_reached",
	base_missing: "not_found",
	conflict: "conflict",
} as const;

function pdfProblem(result: Extract<PdfSaveResult, { kind: "refused" }>): ApiProblem {
	const code = result.reason
		? PDF_PROBLEMS[result.reason]
		: result.status === 429
			? "rate_limited"
			: "unavailable";
	return new ApiProblem(code, result.message);
}

export async function saveNewVersion(
	locals: App.Locals,
	conversation: Conversation,
	fileId: string,
	input: NewVersionInput
): Promise<NewVersionResult> {
	const known = await findConversationFile(conversation, fileId);
	if (!known) throw noFile();
	const repeated = await repeatOf(locals, conversation, known, input);
	if (repeated) return repeated;
	// One app save of a file at a time in this process: the second one sees the first as newer.
	const key = `app\0${conversation._id.toString()}\0${known.name}`;
	return withTurnLock(key, async () => {
		const run = () => save(locals, conversation, known, input);
		if (!/\.pdf$/i.test(known.name)) return run();
		return oneSaveAtATime(locals, run, () => {
			throw new ApiProblem("rate_limited", PDF_SAVE_RUNNING_MESSAGE);
		});
	});
}

async function save(
	locals: App.Locals,
	conversation: Conversation,
	known: ConversationFile,
	input: NewVersionInput
): Promise<NewVersionResult> {
	const conversationId = conversation._id;
	const { baseVersionId, baseContentKey, requestId } = input;
	const fileId = known.id;
	// A second sending of this very request may have waited for the first.
	const repeated = await repeatOf(locals, conversation, known, input);
	if (repeated) return repeated;

	const place = await placeOn(conversationId, input.leafId);
	const lock = await lockStateFor(conversation, fileId, { leafId: place.tip });
	if (!lock) throw noFile();
	if (lock.assistant !== "idle") {
		throw new ApiProblem(
			"file_locked",
			"The assistant is working on this file. Keep your copy and try again later."
		);
	}
	const file = await findConversationFile(conversation, fileId, { leafId: place.tip });
	const base = file?.versions.find((v) => v.id === baseVersionId);
	if (!file || !base) throw noVersion();
	if (base.withheld) throw new ApiProblem("file_withheld", withheldMessage(base.withheld));
	const name = file.name;
	if (base.contentKey !== baseContentKey) {
		// A reply may have rewritten its own version since the app read it.
		const rewritten = await collections.codeExecutionOutputs
			.find({ conversationId, name, earlierShas: baseContentKey }, { projection: { _id: 1 } })
			.toArray();
		if (!rewritten.some((row) => outputVersionId(row._id) === base.id)) {
			throw new ApiProblem(
				"conflict",
				"The content key does not match that version. Read the file again."
			);
		}
	}

	const owner = uploadOwner(locals);
	const upload = await findUpload(owner, input.uploadId);
	if (upload.userUpload.purpose === "code_output") {
		throw new ApiProblem("invalid_request", "This upload is for answering a code run.");
	}
	const taken = await takeUploadBytes(
		owner,
		[input.uploadId],
		conversationId,
		claimKeyOf(input),
		MAX_ATTACHMENT_BYTES,
		[undefined]
	);
	let kept = false;
	try {
		let bytes = await taken.files[0].read();
		const uploadSha = sha256Of(bytes);
		const baseBytes = await readBase(conversation, fileId, baseVersionId, place.tip);
		const [before, after] = await Promise.all([
			typeOf(name, base.mime, baseBytes),
			typeOf(name, base.mime, bytes),
		]);
		const office = officeExtension(name);
		const inspected = office ? inspectOoxml(bytes, office) : null;
		if (before.kind !== after.kind || before.mime !== after.mime || inspected?.ok === false) {
			throw new ApiProblem(
				"unsupported_file_type",
				`${name} cannot be replaced by a file of another type.`
			);
		}
		// Text in UTF-16 is stored as UTF-8, as at any upload.
		if (after.bytes) bytes = after.bytes;
		const mime = base.mime === PASTE_MIME ? "text/plain" : base.mime;
		if (bytes.byteLength > maxAttachmentBytesFor(after.mime, name)) {
			throw new ApiProblem("file_too_large", `${name} is too large for a chat file.`);
		}
		const sha256 = sha256Of(bytes);

		const all = await listConversationFiles(conversation);
		const refused = all
			.flatMap((f) => f.versions)
			.find((v) => v.withheld && v.contentKey === sha256)?.withheld;
		if (refused) throw new ApiProblem("file_withheld", withheldMessage(refused));

		// The privacy rules of a file the user adds: the document reader reads it, and may refuse.
		let withheld: WithheldByPrivacy | undefined;
		if (after.kind === "document" && isExtractableDocument(after.mime)) {
			const reader = await userDocumentReader(locals);
			const extracted = await extractDocument({
				bytes: new Uint8Array(bytes).buffer,
				mime: after.mime,
				filename: name,
				token: locals.token,
				readerModel: reader?.model,
				readerLocal: reader?.local,
			});
			if (!extracted.ok) withheld = extracted.withheld;
		}

		// Nothing to store. What the reader refused is withheld all the same, and a save with this
		// id that another process finished meanwhile answers as it did.
		const asItIs = async (version: ConversationFileVersion) => {
			const done = await repeatOf(locals, conversation, known, input);
			if (!done && withheld) {
				await withholdDeliverable(conversationId, sha256, withheld);
				await withholdStoredFile(conversationId, sha256, withheld);
			}
			await taken.confirm();
			kept = true;
			if (done) return done;
			const refusedNow = withheld && version.contentKey === sha256;
			return unchanged(fileId, refusedNow ? { ...version, withheld } : version);
		};

		if (sha256 === baseContentKey) return await asItIs(base);

		// What an open editor holds and no version has yet is kept first: neither side is lost.
		if (office && (await getLive(conversationId, name))) {
			const userId = locals.user?._id;
			await requestSnapshot({ conversationId, name, ...(userId ? { userId } : {}) });
			await snapshotWorking({ conversationId, name, userId, reason: "saved" });
			if (await workingAhead(conversationId, name)) {
				throw new ApiProblem(
					"unavailable",
					"The changes open in the editor could not be saved first. Try again."
				);
			}
		}

		// The reader and the editor take a while: a reply may have started meanwhile.
		const still = await lockStateFor(conversation, fileId, { leafId: place.tip });
		if (still && still.assistant !== "idle") {
			throw new ApiProblem(
				"file_locked",
				"The assistant is working on this file. Keep your copy and try again later."
			);
		}
		const now = await findConversationFile(conversation, fileId, { leafId: place.tip });
		const current = now?.versions.find((v) => v.current);

		const appSave = { key: requestId, upload: uploadSha };

		if (current && current.contentKey === sha256) {
			const answer = await asItIs(current);
			if (!current.isAttachment) {
				await collections.codeExecutionOutputs.updateOne(
					{ conversationId, name, sha256, "appSaves.key": { $ne: requestId } },
					{
						$push: {
							appSaves: { $each: [{ ...appSave, unchanged: true }], $slice: -APP_SAVES_KEPT },
						},
					}
				);
			}
			return answer;
		}
		const stale = current && current.contentKey !== baseContentKey ? current : undefined;
		let storedName = name;

		if (after.mime === "application/pdf") {
			const result = await commitPdfSave({
				conversationId,
				...(locals.user ? { userId: locals.user._id } : {}),
				messageId: place.answer(base.messageId),
				leafId: place.tip,
				saveKey: requestId,
				name,
				baseSha: baseContentKey,
				bytes,
				withheld,
				appSave,
			});
			if (result.kind === "refused") throw pdfProblem(result);
			if (result.kind === "unchanged") return await asItIs(current ?? base);
			storedName = result.name;
		} else {
			const started = await startedFrom(conversationId, name, baseContentKey, stale?.contentKey, {
				base: base.version,
				newest: stale?.version,
			});
			const stored = await storeUserVersion({
				conversationId,
				userId: locals.user?._id,
				name,
				mime,
				bytes,
				baseSha: baseContentKey,
				tool: APP_EDIT_TOOL,
				summary: `Edited in your own app${started.note}`,
				messageId: place.answer(stale?.messageId ?? base.messageId),
				withheld,
				appSave,
				rowFields: {
					basedOnVersion: started.basedOnVersion,
					...(stale && started.supersededVersion
						? {
								supersededSha256: stale.contentKey,
								supersededVersion: started.supersededVersion,
							}
						: {}),
					...(inspected?.ok ? { contentDigest: inspected.digest } : {}),
				},
			}).catch((err) => {
				if (!isDuplicateKeyError(err)) throw err;
				throw new ApiProblem("conflict", "The file changed while it was being saved. Try again.");
			});
			if (!stored.ok) {
				throw new ApiProblem("limit_reached", "This chat has reached its limit for saved files.");
			}
		}
		// Another writer (a reply, another process) may have stored since: only the newest is opened.
		if (office && (await latestVersionOf(conversationId, storedName))?.sha256 === sha256) {
			await adoptSnapshot(conversationId, storedName, sha256);
		}
		const row = await collections.codeExecutionOutputs.findOne(
			{ conversationId, name: storedName, sha256 },
			{ projection: { supersededSha256: 1 } }
		);
		if (!row) throw noVersion();
		const ours = outputVersionId(row._id);
		// Listed again: what appeared since the look above is not in this save either.
		const later = await findConversationFile(conversation, fileId, { leafId: place.tip });
		const seen = new Set(now?.versions.map((v) => v.id));
		const appeared = later?.versions
			.filter((v) => !seen.has(v.id) && v.id !== ours && !v.side)
			.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
			.at(-1)?.id;
		// An earlier version the user came back to carries an older save's note, not this one's.
		const superseded =
			appeared ?? versionOf(later, seen.has(ours) ? stale?.contentKey : row.supersededSha256, ours);
		await collections.codeExecutionOutputs.updateOne(
			{ _id: row._id, "appSaves.key": requestId },
			{ $set: { "appSaves.$.supersededVersionId": superseded } }
		);
		await taken.confirm();
		kept = true;
		return await answerFor(conversation, fileId, input.leafId, row._id, superseded);
	} finally {
		if (!kept) await taken.release();
	}
}
