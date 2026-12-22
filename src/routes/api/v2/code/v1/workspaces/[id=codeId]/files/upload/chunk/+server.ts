import { error } from "@sveltejs/kit";
import { filesUploadChunk } from "#lib/codeContract.ts";
import { UPLOAD_MAX_CHUNK_BYTES } from "#lib/constants/transfer.ts";
import { uploadFailure, uploadGate } from "#lib/server/code/panel/upload.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Each chunk request carries raw bytes; this route forwards them as base64.
export const POST = codeRoute(filesUploadChunk, async (ctx) => {
	await uploadGate(ctx);
	const declared = Number(ctx.event.request.headers.get("content-length") ?? "0");
	if (declared > UPLOAD_MAX_CHUNK_BYTES) error(413, "A chunk is at most 16 MiB.");
	const { uploadId, offset } = ctx.query();
	const bytes = Buffer.from(await ctx.event.request.arrayBuffer());
	if (bytes.length > UPLOAD_MAX_CHUNK_BYTES) error(413, "A chunk is at most 16 MiB.");
	try {
		const { received } = await ctx.link.filesUploadChunk({
			uploadId: uploadId as string,
			offset,
			content: bytes.toString("base64"),
		});
		return ctx.json({ received }, { headers: { "Cache-Control": "private, no-store" } });
	} catch (err) {
		return uploadFailure(err);
	}
});

export const fallback = codeFallback;
