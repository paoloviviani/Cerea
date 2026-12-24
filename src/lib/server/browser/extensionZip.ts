/**
 * The browser extension as a zip, for users to download (ADR 0149). The files are those of
 * `extension/`, bundled into the server build as they are, so the download always matches the
 * server's version. A new file of the extension must match a pattern below
 * (`extensionZip.spec.ts` compares with the folder).
 */
import { createHash } from "node:crypto";
import { zipSync, strToU8 } from "fflate";

const textFiles = import.meta.glob(
	[
		"/extension/manifest.json",
		"/extension/background.js",
		"/extension/panel.{html,css,js}",
		"/extension/shared/*.js",
		"/extension/sw/*.js",
	],
	{ query: "?raw", import: "default", eager: true }
) as Record<string, string>;

/** As `data:` URLs. */
const binaryFiles = import.meta.glob("/extension/icons/*.png", {
	query: "?inline",
	import: "default",
	eager: true,
}) as Record<string, string>;

/**
 * The same date in every entry, so the bytes do not change. Built from local fields because the
 * zip stores local ones: the result does not depend on the server's time zone.
 */
const MTIME = new Date(2000, 0, 1);

let built: { bytes: Uint8Array<ArrayBuffer>; etag: string } | null = null;

export function extensionZip(): { bytes: Uint8Array<ArrayBuffer>; etag: string } {
	if (built) return built;
	// The files are at the root of the zip: unzipping creates a folder named after it, and that
	// folder is the one "Load unpacked" wants, with manifest.json in it.
	const entries: [string, Uint8Array][] = [
		...Object.entries(textFiles).map(
			([path, text]) => [path, strToU8(text)] as [string, Uint8Array]
		),
		...Object.entries(binaryFiles).map(
			([path, url]) =>
				[path, Buffer.from(url.slice(url.indexOf(",") + 1), "base64")] as [string, Uint8Array]
		),
	].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const bytes = new Uint8Array(
		zipSync(
			Object.fromEntries(entries.map(([path, data]) => [path.slice("/extension/".length), data])),
			{
				mtime: MTIME,
			}
		)
	);
	const etag = `"${createHash("sha256").update(bytes).digest("base64url")}"`;
	built = { bytes, etag };
	return built;
}
