import { createHash } from "node:crypto";
import type { FileVersion } from "#lib/types/FileRegistry.ts";

/**
 * Names one version. The main file's digest does not: two versions can differ only in the files
 * kept with it, and the same content can come back later. The time a version was made does not
 * change while it is kept.
 */
export function agentVersionId(version: Pick<FileVersion, "sha256" | "files" | "at">): string {
	const files = (version.files ?? [])
		.map((file) => [file.relPath, file.sha256])
		.sort(([a], [b]) => (a < b ? -1 : 1));
	return createHash("sha256")
		.update(JSON.stringify([version.sha256, files, version.at.getTime()]))
		.digest("hex");
}
