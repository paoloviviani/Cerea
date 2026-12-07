import { createHash } from "node:crypto";
import { Unzip, UnzipInflate, UnzipPassThrough, unzipSync } from "fflate";

/**
 * What Cerea checks on the bytes a Document Server hands back before it stores them as a version.
 * A Document Server is trusted with the shared secret, not with the content of the file store: the
 * result must be a well-formed Office Open XML package of the kind that was opened, small enough to
 * unpack, with nothing that tries to climb out of it.
 */
export type OfficeKind = "docx" | "xlsx" | "pptx";

/** The part that makes a package a Word, Excel or PowerPoint file. */
const MAIN_PART: Record<OfficeKind, string> = {
	docx: "word/document.xml",
	xlsx: "xl/workbook.xml",
	pptx: "ppt/presentation.xml",
};

/** Parts that change on every save without the content changing (dates, revision, editing time). */
const VOLATILE_PARTS = new Set(["docProps/core.xml", "docProps/app.xml"]);

export const MAX_ENTRIES = 20_000;
/** What the entries may add up to once unpacked (declared in the zip's directory, and counted as they unpack). */
export const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
/** A part over this size may expand by at most `MAX_RATIO` times what it weighs packed (the documents service's rule). */
const RATIO_EXEMPT_BYTES = 1024 * 1024;
export const MAX_RATIO = 200;

export type OoxmlVerdict = { ok: true; digest: string } | { ok: false; reason: string };

export function inspectOoxml(
	bytes: Uint8Array,
	kind: OfficeKind,
	limits: { maxUnpackedBytes?: number } = {}
): OoxmlVerdict {
	if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
		return { ok: false, reason: "not a zip file" };
	}
	// First pass: names and declared sizes only (the filter refuses every entry, nothing is unpacked).
	const names: string[] = [];
	let declared = 0;
	let tooMany = false;
	let bomb = false;
	try {
		unzipSync(bytes, {
			filter(file) {
				if (names.length >= MAX_ENTRIES) tooMany = true;
				else names.push(file.name);
				declared += file.originalSize;
				if (
					file.originalSize > RATIO_EXEMPT_BYTES &&
					file.originalSize > MAX_RATIO * Math.max(file.size, 1)
				)
					bomb = true;
				return false;
			},
		});
	} catch {
		return { ok: false, reason: "the zip directory is damaged" };
	}
	if (tooMany) return { ok: false, reason: "too many entries" };
	const maxUnpacked = limits.maxUnpackedBytes ?? MAX_UNPACKED_BYTES;
	if (declared > maxUnpacked || bomb) return { ok: false, reason: "unpacks to too much data" };
	for (const name of names) {
		if (name.startsWith("/") || name.includes("\\") || name.split("/").includes("..")) {
			return { ok: false, reason: "an entry has an unsafe path" };
		}
	}
	if (!names.includes("[Content_Types].xml") || !names.includes(MAIN_PART[kind])) {
		return { ok: false, reason: `not a ${kind} package` };
	}
	// Second pass: the content digest, over everything that is not a volatile part. Streamed, one
	// part at a time and counted as it inflates (the directory's sizes are only a claim), so what
	// is held in memory is a chunk and a 32-byte hash per part, never the unpacked package.
	const hashes = new Map<string, Buffer>();
	let unpacked = 0;
	let failure: string | null = null;
	const unzip = new Unzip((file) => {
		if (failure) return;
		const name = file.name;
		if (name.startsWith("/") || name.includes("\\") || name.split("/").includes("..")) {
			failure = "an entry has an unsafe path";
			return;
		}
		const skip = name.endsWith("/") || VOLATILE_PARTS.has(name);
		const hash = createHash("sha256");
		file.ondata = (err, chunk, final) => {
			if (failure) return;
			if (err) {
				failure = "an entry cannot be unpacked";
				file.terminate();
				return;
			}
			unpacked += chunk.byteLength;
			if (unpacked > maxUnpacked) {
				failure = "unpacks to too much data";
				file.terminate();
				return;
			}
			if (skip) return;
			hash.update(chunk);
			if (final) hashes.set(name, hash.digest());
		};
		file.start();
	});
	unzip.register(UnzipInflate);
	unzip.register(UnzipPassThrough);
	try {
		unzip.push(bytes, true);
	} catch {
		return { ok: false, reason: "an entry cannot be unpacked" };
	}
	if (failure) return { ok: false, reason: failure };
	const digest = createHash("sha256");
	for (const name of [...hashes.keys()].sort()) {
		digest.update(name).update("\0");
		digest.update(hashes.get(name) as Buffer);
	}
	return { ok: true, digest: digest.digest("hex") };
}
