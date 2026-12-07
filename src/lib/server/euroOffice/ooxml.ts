import { createHash } from "node:crypto";
import { unzipSync } from "fflate";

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
/** What the entries may add up to once unpacked (declared in the zip's directory). */
export const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;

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
	try {
		unzipSync(bytes, {
			filter(file) {
				if (names.length >= MAX_ENTRIES) tooMany = true;
				else names.push(file.name);
				declared += file.originalSize;
				return false;
			},
		});
	} catch {
		return { ok: false, reason: "the zip directory is damaged" };
	}
	if (tooMany) return { ok: false, reason: "too many entries" };
	if (declared > (limits.maxUnpackedBytes ?? MAX_UNPACKED_BYTES))
		return { ok: false, reason: "unpacks to too much data" };
	for (const name of names) {
		if (name.startsWith("/") || name.includes("\\") || name.split("/").includes("..")) {
			return { ok: false, reason: "an entry has an unsafe path" };
		}
	}
	if (!names.includes("[Content_Types].xml") || !names.includes(MAIN_PART[kind])) {
		return { ok: false, reason: `not a ${kind} package` };
	}
	// Second pass: the content digest, over everything that is not a volatile part. The declared
	// sizes bound what is unpacked (the first pass added them up).
	let files: Record<string, Uint8Array>;
	try {
		files = unzipSync(bytes, {
			filter: (file) => !VOLATILE_PARTS.has(file.name) && file.originalSize >= 0,
		});
	} catch {
		return { ok: false, reason: "an entry cannot be unpacked" };
	}
	const digest = createHash("sha256");
	for (const name of Object.keys(files).sort()) {
		if (name.endsWith("/")) continue;
		digest.update(name).update("\0");
		digest.update(createHash("sha256").update(files[name]).digest());
	}
	return { ok: true, digest: digest.digest("hex") };
}
