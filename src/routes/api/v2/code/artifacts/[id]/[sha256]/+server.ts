/**
 * One version of an agent artifact, from Cerea's copy: the main file, or with `?file=<path>` one
 * of the files kept with a page (it must be named in the version's manifest). The caller's own
 * session is the only credential and the copy must be theirs (a stranger's id is a 404). It works
 * with the computer offline.
 *
 * What it serves is data, never a page: always `Content-Disposition: attachment`, sandboxed by CSP,
 * `nosniff`, and typed `application/octet-stream`. The registry's `mime` is a label for lists; the
 * panel decides how to show a file itself (the same sandboxed views as the chat's own files).
 */
import { error } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { ObjectId } from "mongodb";
import { Readable } from "node:stream";
import { collections } from "#lib/server/database.ts";
import { CAS_BUCKET, SHA256_HEX } from "#lib/server/blobs/contentAddressed.ts";
import { requireCodeAgents } from "#lib/server/codeDevices.ts";
import { attachmentDisposition } from "#lib/server/files/contentDisposition.ts";
import { findOwnedBlob } from "#lib/server/transfer/blobRefs.ts";
import { getFile } from "#lib/server/transfer/fileRegistry.ts";

export const GET: RequestHandler = async ({ locals, params, url }) => {
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	if (!ObjectId.isValid(params.id) || !SHA256_HEX.test(params.sha256)) error(404, "No such file.");
	const file = await getFile(locals.user._id, new ObjectId(params.id));
	const version = file?.versions.find((v) => v.sha256 === params.sha256);
	if (!file || !version || file.scope.kind !== "agentSession") error(404, "No such file.");
	let sha256 = version.sha256;
	let name = file.path.split("/").pop() ?? "download";
	const rel = url.searchParams.get("file");
	if (rel !== null) {
		const entry = version.files?.find((f) => f.relPath === rel);
		if (!entry) error(404, "No such file.");
		sha256 = entry.sha256;
		name = rel.split("/").pop() ?? name;
	}
	// Under whichever key the owner's blob is stored with (ADR 0161).
	const blob = (await findOwnedBlob(locals.user._id, sha256))?.blob;
	if (!blob) error(404, "The copy is gone.");
	const stream = await collections.blobStore.open(CAS_BUCKET, blob.id);
	return new Response(blob.length === 0 ? null : (Readable.toWeb(stream) as ReadableStream), {
		headers: {
			"Content-Type": "application/octet-stream",
			"Content-Security-Policy":
				"default-src 'none'; script-src 'none'; style-src 'none'; sandbox;",
			"X-Content-Type-Options": "nosniff",
			"Content-Disposition": attachmentDisposition(name),
			"Content-Length": String(blob.length),
			"Cache-Control": "private, no-store",
			ETag: `"${sha256}"`,
		},
	});
};
