/** The bytes a document's `cerea-file:` reference names: a picture of this chat, and no other file. */
import type { ObjectId } from "mongodb";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { DOCUMENT_PICTURES } from "#lib/server/artifactEdits/documentFile.ts";
import { attachmentDisposition } from "./contentDisposition";
import { downloadFile, PROTECTIVE_HEADERS } from "./downloadFile";

export async function documentPicture(conversationId: ObjectId, sha256: string): Promise<Response> {
	const none = () => new ApiProblem("not_found", "There is no such picture in this chat.");
	if (!/^[0-9a-f]{64}$/.test(sha256)) throw none();
	const file = await downloadFile(sha256, conversationId, { raw: true }).catch((err) => {
		if (err?.status === 403) {
			throw new ApiProblem("file_withheld", "This file is withheld by a privacy rule.");
		}
		if (err?.status === 404) throw none();
		throw err;
	});
	if (!file.bytes || !DOCUMENT_PICTURES.has(file.mime)) throw none();
	return new Response(new Uint8Array(file.bytes), {
		headers: {
			...PROTECTIVE_HEADERS,
			"Content-Type": file.mime,
			"Content-Disposition": attachmentDisposition(file.name),
			"Cache-Control": "private, no-cache",
		},
	});
}
