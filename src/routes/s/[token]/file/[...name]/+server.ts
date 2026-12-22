/**
 * What a link lets a visitor download (ADR 0120): the snapshot's own file and
 * nothing else. The name must equal the snapshot's, so no path, however it is
 * spelled, reaches anything but that. Always an attachment, never sniffed, and
 * as a type browsers will not run.
 */
import type { RequestHandler } from "./$types";
import { Readable } from "node:stream";
import { collections } from "#lib/server/database.ts";
import { isBlobNotFound } from "#lib/server/blobs/types.ts";
import { CAS_BUCKET } from "#lib/server/blobs/contentAddressed.ts";
import { findOwnedBlob } from "#lib/server/transfer/blobRefs.ts";
import { findActiveShare, viewableOf } from "#lib/server/sharing/shares.ts";
import { accessFor, notAvailable } from "#lib/server/sharing/serve.ts";
import { attachmentHeaders, downloadName } from "#lib/server/sharing/pages.ts";

export const GET: RequestHandler = async (event) => {
	const { token, name } = event.params;
	const locale = event.locals.locale ?? "en";
	const shared = await findActiveShare(token);
	if (!shared) return notAvailable(locale);

	if (accessFor(event, shared) !== "ok") return notAvailable(locale);

	// The download is the file as it was kept, not the page bundled for the viewer.
	const share = await viewableOf(shared, { bundle: false });
	if (!share || name !== downloadName(share)) return notAvailable(locale);

	const snapshot = share.snapshot;
	if (snapshot.kind === "text") {
		const bytes = Buffer.from(snapshot.content, "utf8");
		return new Response(bytes, { headers: attachmentHeaders(name, "text/plain", bytes.length) });
	}

	if (share.agent) {
		// A file an agent showed (ADR 0150 item 3): the owner's copy in the registry. The version
		// was looked up again just now (`findViewableShare`); a blob that went since is a 404.
		const blob = (await findOwnedBlob(share.ownerId, snapshot.sha256))?.blob;
		if (!blob) return notAvailable(locale);
		try {
			const stream = await collections.blobStore.open(CAS_BUCKET, blob.id);
			return new Response(blob.length === 0 ? null : (Readable.toWeb(stream) as ReadableStream), {
				headers: attachmentHeaders(snapshot.name, snapshot.mime, blob.length),
			});
		} catch (err) {
			if (isBlobNotFound(err)) return notAvailable(locale);
			throw err;
		}
	}
	if (!share.conversationId) return notAvailable(locale);

	const row = await collections.codeExecutionOutputs.findOne({
		conversationId: share.conversationId,
		sha256: snapshot.sha256,
		name: snapshot.name,
		tool: { $ne: "mcp_app" },
	});
	if (!row || row.withheld) return notAvailable(locale);
	// The same bytes under another name may be the one a privacy rule refused.
	const refused = await collections.codeExecutionOutputs.findOne({
		conversationId: share.conversationId,
		sha256: snapshot.sha256,
		withheld: { $exists: true },
	});
	if (refused) return notAvailable(locale);
	try {
		const stream = await collections.blobStore.open("codeOutputs", row.gridFsId);
		return new Response(Readable.toWeb(stream) as ReadableStream, {
			headers: attachmentHeaders(snapshot.name, snapshot.mime, row.size),
		});
	} catch (err) {
		if (isBlobNotFound(err)) return notAvailable(locale);
		throw err;
	}
};
