/**
 * The /code explorer's pure parts: git decorations for the tree (a file's
 * own letter, rolled up to every folder above it) and human sizes.
 */
import { formatNumber } from "$lib/i18n/format";

export type GitBadge = "M" | "A" | "D" | "R" | "U" | "?";

/** Which letter wins when several changes sit under one folder. */
const BADGE_WEIGHT: Record<GitBadge, number> = { U: 6, D: 5, M: 4, R: 3, A: 2, "?": 1 };

/** One porcelain-v2 X/Y pair → the badge the tree shows. */
export function badgeOf(x: string, y: string): GitBadge | null {
	if (x === "?" || y === "?") return "?";
	if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) return "U";
	for (const code of [x, y]) {
		if (code === "D") return "D";
	}
	for (const code of [x, y]) {
		if (code === "R" || code === "C") return "R";
	}
	for (const code of [x, y]) {
		if (code === "A") return "A";
	}
	for (const code of [x, y]) {
		if (code === "M" || code === "T") return "M";
	}
	return null;
}

/**
 * path → badge for every changed file, and for every folder above one: the
 * strongest letter among what it holds.
 */
export function gitBadges(
	entries: Array<{ path: string; x: string; y: string }>
): Map<string, GitBadge> {
	const out = new Map<string, GitBadge>();
	const put = (path: string, badge: GitBadge) => {
		const prev = out.get(path);
		if (!prev || BADGE_WEIGHT[badge] > BADGE_WEIGHT[prev]) out.set(path, badge);
	};
	for (const e of entries) {
		const badge = badgeOf(e.x, e.y);
		if (!badge) continue;
		put(e.path, badge);
		const parts = e.path.split("/");
		for (let i = parts.length - 1; i > 0; i -= 1) put(parts.slice(0, i).join("/"), badge);
	}
	return out;
}

export function humanSize(bytes: number): string {
	// i18n: literal (unit symbols are the same in every language)
	if (bytes < 1024) return `${formatNumber(bytes)} B`;
	const units = ["KB", "MB", "GB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	const digits = value < 10 ? 1 : 0;
	return `${formatNumber(value, { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${units[unit]}`;
}

/** Why the file browser cannot save on a machine, or null when it can. The
 * three halves of the rule: the deployment's switch, the machine's galopin
 * implementing `files.write`, and the machine's own `fileWrite` policy. */
export type FileSaveBlock = "deployment" | "machine" | "policy";

export function fileSaveBlock(
	deploymentOn: boolean,
	device:
		| {
				machine?: { capabilities: { fileWrite?: boolean } } | null;
				policy?: { fileWrite?: "allowed" | "denied" } | null;
		  }
		| undefined
): FileSaveBlock | null {
	if (!deploymentOn) return "deployment";
	if (device?.machine?.capabilities.fileWrite !== true) return "machine";
	if (device.policy?.fileWrite !== "allowed") return "policy";
	return null;
}

/** Whether the file browser offers Download: reading is enough, so only the
 * galopin's `fileDownload` capability matters. */
export function fileDownloadAllowed(
	device: { machine?: { capabilities: { fileDownload?: boolean } } | null } | undefined
): boolean {
	return device?.machine?.capabilities.fileDownload === true;
}

/** Whether the file browser offers Download as zip on folders. */
export function folderDownloadAllowed(
	device: { machine?: { capabilities: { folderDownload?: boolean } } | null } | undefined
): boolean {
	return device?.machine?.capabilities.folderDownload === true;
}

/** Whether the file browser may upload: saving is allowed and this galopin
 * implements `files.upload` (an older one hides the button). */
export function fileUploadAllowed(
	saveBlock: FileSaveBlock | null,
	device: { machine?: { capabilities: { fileUpload?: boolean } } | null } | undefined
): boolean {
	return saveBlock === null && device?.machine?.capabilities.fileUpload === true;
}

/** Whether this galopin implements `files.find` and `files.grep` (quick open
 * and search in files). An older one shows the controls with an update note. */
export function fileSearchAllowed(
	device: { machine?: { capabilities: { fileSearch?: boolean } } | null } | undefined
): boolean {
	return device?.machine?.capabilities.fileSearch === true;
}

/** Whether this galopin implements `files.watch`: the tree and the open file
 * then refresh when something changes, with no polling. Without it, the
 * explorer refreshes by hand and at each turn boundary, as before. */
export function fileWatchAllowed(
	device: { machine?: { capabilities: { fileWatch?: boolean } } | null } | undefined
): boolean {
	return device?.machine?.capabilities.fileWatch === true;
}

/** Whether this galopin implements `git.*` (the small git panel). An older one
 * shows the panel with an update note. */
export function gitAllowed(
	device: { machine?: { capabilities: { git?: boolean } } | null } | undefined
): boolean {
	return device?.machine?.capabilities.git === true;
}
