/** Helpers for the /code explorer's search (ADR 0135): pure, so they test without a browser. */
import type { GrepMatch } from "$lib/types/machineProtocol";

/** One file's matches, in line order. */
export interface GrepGroup {
	path: string;
	matches: GrepMatch[];
}

/** The machine returns matches in path order; this groups them by file. */
export function groupMatches(matches: GrepMatch[]): GrepGroup[] {
	const groups: GrepGroup[] = [];
	for (const match of matches) {
		const last = groups[groups.length - 1];
		if (last && last.path === match.path) last.matches.push(match);
		else groups.push({ path: match.path, matches: [match] });
	}
	return groups;
}

/** A line cut around its match, so the hit stays in view on a narrow pane.
 * `column` is 1-based in characters; `length` is the hit's length when known
 * (a plain search), else 0 and nothing is marked. */
export function snippet(
	text: string,
	column: number,
	length: number,
	lead = 24
): { before: string; hit: string; after: string; cut: boolean } {
	const chars = Array.from(text);
	const at = Math.max(0, Math.min(column - 1, chars.length));
	const start = at > lead ? at - lead : 0;
	const hitEnd = Math.min(chars.length, at + Math.max(0, length));
	return {
		before: chars.slice(start, at).join(""),
		hit: chars.slice(at, hitEnd).join(""),
		after: chars.slice(hitEnd).join(""),
		cut: start > 0,
	};
}

/** A path as a file name and the folder it is in ("" at the root). */
export function splitPath(path: string): { name: string; dir: string } {
	const i = path.lastIndexOf("/");
	return i < 0 ? { name: path, dir: "" } : { name: path.slice(i + 1), dir: path.slice(0, i) };
}
