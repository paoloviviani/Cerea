/**
 * A tool call's image (PROTOCOL.md §6 session.attachment, §7): raw bytes, fetched from the machine
 * on each view and never persisted here. The machine is untrusted, so the bytes are judged on their
 * own: magic numbers decide the type (its claimed mime is ignored), the header's pixel count must
 * fit the budget, and the content must hash to the sha asked for (which is what makes the immutable
 * caching below sound). The sha in the URL is not a capability: the op answers only for a session of
 * this person's paired machine, and only for an image that session itself listed.
 */
import { createHash } from "node:crypto";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import {
	MAX_TOOL_IMAGE_BYTES,
	inspectImage,
	withinPixelBudget,
} from "#lib/server/code/toolImages.ts";
import { logger } from "#lib/server/logger.ts";
import { callOp } from "./errors.ts";
import { refuse } from "./refusal.ts";

export async function toolImageResponse(
	event: Parameters<typeof recordCodeAudit>[0],
	link: MachineLink,
	deviceId: string,
	sessionId: string,
	sha256: string
): Promise<Response> {
	const { data } = await callOp(() => link.sessionAttachment({ sessionId, sha256 }));
	// Refuse before decoding what could not be served anyway.
	if (typeof data !== "string" || data.length > Math.ceil((MAX_TOOL_IMAGE_BYTES * 4) / 3) + 4) {
		refuse(413, "file_too_large", "That image is too large to show.");
	}
	const bytes = Buffer.from(data, "base64");
	if (bytes.length === 0 || bytes.length > MAX_TOOL_IMAGE_BYTES) {
		refuse(413, "file_too_large", "That image is too large to show.");
	}
	const image = inspectImage(bytes);
	if (!image) {
		refuse(415, "unsupported_file_type", "Only raster images (PNG, JPEG, GIF, WebP) are shown.");
	}
	if (!withinPixelBudget(image)) {
		refuse(413, "file_too_large", "That image has too many pixels to show.");
	}
	if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
		logger.warn({ deviceId, sessionId }, "code: attachment bytes do not match their sha256");
		refuse(502, "upstream_error", "The machine sent a different image than it listed.");
	}
	await recordCodeAudit(event, {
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
}
