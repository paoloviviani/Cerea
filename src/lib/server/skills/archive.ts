/**
 * Zip import for a multi-file skill (Stage 3, ADR 0072).
 *
 * A zip of a skill folder is the natural on-disk shape the open format
 * already uses: `SKILL.md` at the root, plus optional `scripts/`,
 * `references/` and `assets/` directories beside it. This module unpacks
 * one, finds the single `SKILL.md`, and validates everything else against
 * it — never against a filesystem, never executed. `fflate` does the
 * deflate/zip framing; `parse.ts` owns what a valid skill and a valid
 * bundled-file path look like.
 */

import { unzipSync, type UnzipFileInfo } from "fflate";
import { logger } from "#lib/server/logger.ts";
import type { SkillFile } from "#lib/types/Skill.ts";
import {
	SKILL_FILE_PREFIXES,
	SKILL_MAX_FILE_BYTES,
	skillFilesFailure,
	validateSkillFiles,
	type SkillParseFailure,
} from "./parse";

export interface ParsedSkillArchive {
	/** The raw SKILL.md text, frontmatter included — validated separately by `parseSkill`. */
	content: string;
	/** Every other file in the folder, path-validated and size-capped. */
	files: SkillFile[];
}

function fail(reason: string, context?: Record<string, unknown>): SkillParseFailure {
	logger.warn({ ...(context ?? {}), reason }, "[skills] rejecting invalid skill archive");
	return { reason };
}

/**
 * Artifacts a zip tool adds that are not the skill's own data — a Finder
 * `.DS_Store`, an AppleDouble resource fork, macOS's `__MACOSX/` sidecar
 * directory. Skipped rather than rejected: refusing a whole import because
 * of a Finder quirk would be hostile, and none of this is anything the
 * skill folder itself put there.
 */
function isZipJunk(path: string): boolean {
	if (path.startsWith("__MACOSX/")) return true;
	const base = path.slice(path.lastIndexOf("/") + 1);
	return base === ".DS_Store" || base.startsWith("._");
}

/**
 * What an entry holds once unpacked. A compressed one is inflated into a buffer of its declared
 * size and no further; a stored one is copied at its size in the archive, whatever it declares.
 */
const unpackedSize = (entry: UnzipFileInfo): number =>
	entry.compression === 0 ? entry.size : entry.originalSize;

/** Every entry's name and size, with nothing unpacked. */
function listZip(buffer: Uint8Array): UnzipFileInfo[] {
	const entries: UnzipFileInfo[] = [];
	unzipSync(buffer, {
		filter: (entry) => {
			entries.push(entry);
			return false;
		},
	});
	return entries;
}

/**
 * Unpack a zip of a skill folder. Accepts the folder zipped either flat
 * (`SKILL.md` at the zip root) or wrapped in one directory (`docx/SKILL.md`,
 * the shape a "download this folder" zip produces) — exactly one `SKILL.md`
 * is required either way, and its containing directory becomes the root
 * every other entry is validated relative to. An entry outside that root
 * folder entirely is rejected (a zip of a skill folder should contain only
 * that folder); an entry inside it that is not under `scripts/`,
 * `references/` or `assets/` — a `LICENSE.txt` beside `SKILL.md`, say, which
 * the anthropics skills actually ship — is dropped rather than failing the
 * import, since nothing in this app has a channel to read it anyway.
 */
export function parseSkillZip(buffer: Uint8Array): ParsedSkillArchive | SkillParseFailure {
	const invalidZip = (err: unknown) =>
		fail(`not a valid zip archive: ${err instanceof Error ? err.message : String(err)}`);
	let listed: UnzipFileInfo[];
	try {
		listed = listZip(buffer);
	} catch (err) {
		return invalidZip(err);
	}

	// A name listed twice is its last entry, as when everything is unpacked.
	const sizes = new Map<string, { index: number; size: number }>();
	listed.forEach((entry, index) => {
		if (entry.name.endsWith("/") || isZipJunk(entry.name)) return;
		sizes.set(entry.name, { index, size: unpackedSize(entry) });
	});
	const paths = [...sizes.keys()];
	const skillMdPaths = paths.filter((path) => path === "SKILL.md" || path.endsWith("/SKILL.md"));
	if (skillMdPaths.length === 0) {
		return fail("the zip has no SKILL.md at the root of the skill folder");
	}
	if (skillMdPaths.length > 1) {
		return fail("the zip has more than one SKILL.md — zip a single skill folder", {
			paths: skillMdPaths,
		});
	}
	const skillMdPath = skillMdPaths[0] as string;
	const root = skillMdPath.slice(0, skillMdPath.length - "SKILL.md".length);

	const bundled: { path: string; from: string }[] = [];
	for (const path of paths) {
		if (path === skillMdPath) continue;
		if (!path.startsWith(root)) {
			return fail(`\`${path}\` is outside the skill folder \`${root || "."}\``, { path });
		}
		const relative = path.slice(root.length);
		// A real skill folder ships more than its SKILL.md and its three
		// bundled-file directories — the anthropics skills repo, for one, puts
		// a LICENSE.txt beside every skill. Anything not claiming to be a
		// bundled file is metadata the model has no channel to read anyway
		// (there is no `load_skill_file` path for it), so it is left out
		// rather than failing the whole import over it. A path that DOES
		// claim scripts/references/assets still goes through the strict
		// checks below — this only widens what is silently dropped, not what
		// is accepted.
		if (!SKILL_FILE_PREFIXES.some((prefix) => relative.startsWith(prefix))) {
			logger.info(
				{ path: relative },
				"[skills] ignoring a skill-folder file outside scripts/references/assets"
			);
			continue;
		}
		bundled.push({ path: relative, from: path });
	}

	const sizeOf = (path: string) => sizes.get(path)?.size ?? 0;
	if (sizeOf(skillMdPath) > SKILL_MAX_FILE_BYTES) {
		return fail(`file \`SKILL.md\` exceeds the ${SKILL_MAX_FILE_BYTES}-byte per-file limit`);
	}
	const over = skillFilesFailure(bundled.map(({ path, from }) => ({ path, size: sizeOf(from) })));
	if (over) return over;

	// Only what passed is unpacked.
	const wanted = new Set(
		[skillMdPath, ...bundled.map(({ from }) => from)].map((path) => sizes.get(path)?.index)
	);
	let entries: Record<string, Uint8Array>;
	try {
		let index = 0;
		entries = unzipSync(buffer, { filter: () => wanted.has(index++) });
	} catch (err) {
		return invalidZip(err);
	}

	const content = Buffer.from(entries[skillMdPath] as Uint8Array).toString("utf8");
	const files = validateSkillFiles(
		bundled.map(({ path, from }) => ({ path, data: entries[from] as Uint8Array }))
	);
	if (!Array.isArray(files)) return files;
	return { content, files };
}
