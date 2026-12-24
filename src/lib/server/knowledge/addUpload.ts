/** A finished upload (`/api/v3/uploads`) as a document of a knowledge base. */
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { logger } from "#lib/server/logger.ts";
import { takeUploadBytes } from "#lib/server/uploads/userUploads.ts";
import {
	attachFile,
	deleteUpload,
	MAX_UPLOAD_BYTES,
	reachableStore,
	storeUpload,
	type Caller,
} from "./service.ts";

/** One upload added to one base is one document, however many calls ask at once. */
function documentIdOf(uploadId: string, baseId: ObjectId): ObjectId {
	const digest = createHash("sha256").update(`${uploadId}:${baseId.toString()}`).digest("hex");
	return new ObjectId(digest.slice(0, 24));
}

export async function addUploadedDocument(
	storeId: string,
	caller: Caller,
	token: string,
	{ uploadId, title }: { uploadId: string; title?: string }
) {
	// Before the upload is claimed: nothing is used up for a base that is not the caller's to add to.
	const base = await reachableStore(storeId, caller, "owner");
	// The same upload sent again shares the claim, and the same bytes answer the same document.
	const held = await takeUploadBytes(
		caller.userId,
		[uploadId],
		base._id,
		`knowledge:${base._id.toString()}`,
		MAX_UPLOAD_BYTES,
		[undefined, "knowledge"]
	);
	try {
		const [file] = held.files;
		if (!file) throw new ApiProblem("not_found", "There is no such upload.");
		const stored = await storeUpload(
			{ name: file.name, bytes: await file.read(), mime: file.mime },
			caller.userId
		);
		let document;
		try {
			document = await attachFile(
				storeId,
				caller,
				token,
				{ file_id: stored.id, title },
				{ background: true, documentId: documentIdOf(uploadId, base._id) }
			);
		} catch (err) {
			await deleteUpload(stored.id, caller).catch((cause) =>
				logger.warn({ err: cause }, "knowledge_upload_copy_left")
			);
			throw err;
		}
		await held.confirm();
		return document;
	} catch (err) {
		await held.release();
		throw err;
	}
}
