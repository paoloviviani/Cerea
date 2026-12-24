/** git's answers from a computer, as `/api/v3/workspaces/git` gives them: no marks to read. */
import type {
	GitBranchesItem,
	GitChangeItem,
	GitCommitItem,
	GitDiffItem,
	GitStatusItem,
} from "#lib/api/v3/git.ts";
import type {
	GitBranchResult,
	GitCommitResult,
	GitDiffResult,
	GitStatusResult,
} from "#lib/types/machineProtocol.ts";

type Entry = GitStatusResult["entries"][number];

/*
 * Every wire field is sent or named here under what carries it, so that a new one fails
 * `npm run check`: `entries` is `changes`; `x` and `y` are `staged`, `unstaged` and `conflicted`;
 * `base`, `current` and `baseName` are `before`, `after` and `comparedWith`.
 */
type AssertNever<T extends never> = T;
export type StatusIsMapped = AssertNever<
	Exclude<keyof GitStatusResult, keyof GitStatusItem | "entries">
>;
export type EntryIsMapped = AssertNever<Exclude<keyof Entry, keyof GitChangeItem | "x" | "y">>;
export type DiffIsMapped = AssertNever<
	Exclude<keyof GitDiffResult, keyof GitDiffItem | "base" | "current" | "baseName">
>;
export type BranchesAreMapped = AssertNever<Exclude<keyof GitBranchResult, keyof GitBranchesItem>>;
export type CommitIsMapped = AssertNever<Exclude<keyof GitCommitResult, keyof GitCommitItem>>;

/** `git status --porcelain=v2`'s letters: the first for the index, the second for the file. */
const KINDS: Record<string, NonNullable<GitChangeItem["staged"]>> = {
	A: "added",
	M: "modified",
	D: "deleted",
	R: "renamed",
	C: "copied",
	T: "type_changed",
};

const kind = (letter: string) =>
	letter === "." || letter === " " ? undefined : (KINDS[letter] ?? "modified");

function change({ path, origPath, x, y }: Entry): GitChangeItem {
	const named = { path, ...(origPath ? { origPath } : {}) };
	if (x === "?") return { ...named, unstaged: "untracked", conflicted: false };
	if (x === "U" || y === "U" || (x === y && (x === "A" || x === "D"))) {
		return { ...named, conflicted: true };
	}
	const staged = kind(x);
	const unstaged = kind(y);
	return {
		...named,
		...(staged ? { staged } : {}),
		...(unstaged ? { unstaged } : {}),
		conflicted: false,
	};
}

export function statusItem(status: GitStatusResult): GitStatusItem {
	// git's own words for "none": `(detached)` for the branch, `(initial)` for the commit.
	return {
		...(!status.detached && status.branch ? { branch: status.branch } : {}),
		detached: status.detached,
		...(status.head && !status.head.startsWith("(") ? { head: status.head } : {}),
		changes: status.entries.map(change),
		truncated: status.truncated,
	};
}

export function diffItem(diff: GitDiffResult): GitDiffItem {
	return {
		path: diff.path,
		staged: diff.staged,
		comparedWith: diff.baseName === "HEAD" ? "head" : "index",
		before: diff.base,
		after: diff.current,
		binary: diff.binary,
		newFile: diff.newFile,
		deleted: diff.deleted,
		large: false,
	};
}

/** For a file the computer will not compare because it is too large. */
export function largeDiff(path: string, staged: boolean, reason: string): GitDiffItem {
	return {
		reason,
		path,
		staged,
		comparedWith: staged ? "head" : "index",
		before: "",
		after: "",
		binary: false,
		newFile: false,
		deleted: false,
		large: true,
	};
}

export function branchesItem(result: GitBranchResult): GitBranchesItem {
	return {
		...(result.current ? { current: result.current } : {}),
		detached: result.detached,
		branches: result.branches.map(({ name, current }) => ({ name, current })),
	};
}

export function commitItem(result: GitCommitResult): GitCommitItem {
	return {
		commit: result.commit,
		summary: result.summary,
		...(result.output ? { output: result.output } : {}),
	};
}
