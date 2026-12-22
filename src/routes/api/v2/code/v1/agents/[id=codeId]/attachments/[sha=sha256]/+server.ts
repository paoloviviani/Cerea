import { createHash } from "node:crypto";
import { error } from "@sveltejs/kit";
import { agentsAttachment } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import {
	MAX_TOOL_IMAGE_BYTES,
	inspectImage,
	withinPixelBudget,
} from "#lib/server/code/toolImages.ts";
import { logger } from "#lib/server/logger.ts";

// A tool call's image (PROTOCOL.md §6 session.attachment, §7): raw bytes, fetched from the machine
// on each view and never persisted here. The machine is untrusted, so the bytes are judged on their
// own: magic numbers decide the type (its claimed mime is ignored), the header's pixel count must
// fit the budget, and the content must hash to the sha asked for (which is what makes the immutable
// caching below sound). The sha in the URL is not a capability: the op answers only for a session of
// this person's paired machine, and only for an image that session itself listed.
export const GET = codeRoute(agentsAttachment, async (ctx) => {
	const sessionId = ctx.params.id;
	const sha256 = ctx.params.sha;
	const { deviceId } = ctx;
	const { data } = await callOp(() => ctx.link.sessionAttachment({ sessionId, sha256 }));
	// Refuse before decoding what could not be served anyway.
	if (typeof data !== "string" || data.length > Math.ceil((MAX_TOOL_IMAGE_BYTES * 4) / 3) + 4) {
		error(413, "That image is too large to show.");
	}
	const bytes = Buffer.from(data, "base64");
	if (bytes.length === 0 || bytes.length > MAX_TOOL_IMAGE_BYTES) {
		error(413, "That image is too large to show.");
	}
	const image = inspectImage(bytes);
	if (!image) error(415, "Only raster images (PNG, JPEG, GIF, WebP) are shown.");
	if (!withinPixelBudget(image)) error(413, "That image has too many pixels to show.");
	if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
		logger.warn({ deviceId, sessionId }, "code: attachment bytes do not match their sha256");
		error(502, "The machine sent a different image than it listed.");
	}
	await recordCodeAudit(ctx.event, {
		action: "attachment.raw",
		deviceId,
		path: `${sessionId}/${sha256}`,
		bytes: bytes.length,
	});
	return new Response(bytes, {
		headers: {
			"content-type": image.mime,
			"content-disposition": "inline",
			"x-content-type-options": "nosniff",
			"content-security-policy": "sandbox; default-src 'none'",
			// Keyed by sha, so the answer never changes; private because a
			// shared cache must not keep a person's screenshots.
			"cache-control": "private, max-age=31536000, immutable",
		},
	});
});

export const fallback = codeFallback;
