/**
 * Request and response helpers the code panel's routes share.
 */
import { error } from "@sveltejs/kit";

export function requireJsonBody(request: Request): void {
	const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
	if (contentType !== "application/json") {
		error(400, "Expected Content-Type: application/json.");
	}
}

export async function readJson(request: Request): Promise<unknown> {
	return request.json().catch(() => null);
}

/** A download is never rendered by this origin: raster images and plain text
 * keep their type (the attachment disposition still saves them), everything
 * else, scripts and HTML and SVG included, is an opaque byte stream. */
export function downloadContentType(mime: string): string {
	return RAW_IMAGE_TYPES.has(mime) || mime.split(";")[0] === "text/plain"
		? mime
		: "application/octet-stream";
}

/** `attachment` with an ASCII fallback and the RFC 5987 UTF-8 name. */
export function contentDisposition(name: string): string {
	const ascii = name.replace(/[^\x20-\x7e]|["\\%;]/g, "_");
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(
		/['()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	)}`;
}

/** The only types the raw file route serves inline. */
export const RAW_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
