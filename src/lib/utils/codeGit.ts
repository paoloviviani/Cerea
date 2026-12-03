/**
 * The git panel's reading of `git.status` entries (PROTOCOL.md §9.3): which
 * files are staged and which are changed (modified, deleted, or not tracked
 * yet), and the letter that tells them apart.
 */
import { m } from "$lib/paraglide/messages";

export interface GitStatusEntry {
	path: string;
	x: string;
	y: string;
	origPath?: string;
}

export interface GitRow {
	path: string;
	/** M modified, A added, D deleted, R renamed, ? not tracked, U in conflict. */
	letter: string;
}

/** X is the index side and Y the working tree side; "." means unchanged there. */
export function gitChangeGroups(entries: GitStatusEntry[]): {
	staged: GitRow[];
	changes: GitRow[];
} {
	const staged: GitRow[] = [];
	const changes: GitRow[] = [];
	for (const e of entries) {
		if (e.x === "?" && e.y === "?") {
			changes.push({ path: e.path, letter: "?" });
			continue;
		}
		if (
			e.x === "U" ||
			e.y === "U" ||
			(e.x === "A" && e.y === "A") ||
			(e.x === "D" && e.y === "D")
		) {
			changes.push({ path: e.path, letter: "U" });
			continue;
		}
		if (e.x !== "." && e.x !== " ") staged.push({ path: e.path, letter: e.x === "C" ? "A" : e.x });
		if (e.y !== "." && e.y !== " ") changes.push({ path: e.path, letter: e.y === "C" ? "A" : e.y });
	}
	const byPath = (a: GitRow, b: GitRow) => a.path.localeCompare(b.path);
	return { staged: staged.sort(byPath), changes: changes.sort(byPath) };
}

/** What a letter means, in words, for a tooltip. */
export function gitLetter(letter: string): string {
	switch (letter) {
		case "M":
			return m["code.git.letter_modified"]();
		case "A":
			return m["code.git.letter_added"]();
		case "D":
			return m["code.git.letter_deleted"]();
		case "R":
			return m["code.git.letter_renamed"]();
		case "U":
			return m["code.git.letter_conflict"]();
		default:
			return m["code.git.letter_untracked"]();
	}
}
