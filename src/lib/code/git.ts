/** The git panel's calls, from a page. */

import type {
	GitBranchResult,
	GitCommitResult,
	GitDiffResult,
	GitStatusResult,
} from "#lib/types/machineProtocol.ts";
import type {
	GitBranchesItem,
	GitChangeItem,
	GitCommitItem,
	GitDiffItem,
	GitStatusItem,
} from "#lib/api/v3/git.ts";
import { CodeApiError } from "#lib/code/client.ts";
import { m } from "#lib/paraglide/messages.js";
import { codeError, codeV3, where } from "#lib/code/v3.ts";
import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";

// -- The small git panel (git.*, §9.3, ADR 0135) ----------------------------------

/** git's letters, which the panel reads (`utils/codeGit.ts`). */
const LETTERS: Record<string, string> = {
	added: "A",
	modified: "M",
	deleted: "D",
	renamed: "R",
	copied: "C",
	type_changed: "T",
};

function entry({ path, origPath, staged, unstaged, conflicted }: GitChangeItem) {
	const letter = (kind: string | undefined) => (kind ? (LETTERS[kind] ?? "M") : ".");
	const [x, y] = conflicted
		? ["U", "U"]
		: unstaged === "untracked"
			? ["?", "?"]
			: [letter(staged), letter(unstaged)];
	return { path, x, y, ...(origPath ? { origPath } : {}) };
}

const branches = (r: GitBranchesItem): GitBranchResult => ({
	current: r.current ?? "",
	detached: r.detached,
	branches: r.branches,
});

const git = (path: string, computerId: string, rest: Record<string, string | undefined>) =>
	`/workspaces/git${path}?${where(computerId, rest)}`;

/** Changed, staged and untracked files plus the branch. A folder that is not a
 * git repository answers 400 with a plain message; a galopin without the `git`
 * capability is refused (`not_supported_by_computer`). */
export async function gitStatus(deviceId: string, workspaceId: string): Promise<GitStatusResult> {
	const status = await codeV3<GitStatusItem>(git("", deviceId, { workspaceId }));
	return {
		branch: status.branch ?? "",
		head: status.head,
		detached: status.detached,
		entries: status.changes.map(entry),
		truncated: status.truncated,
	};
}

/** The two sides of one file as text: the index against the working file, or
 * (`staged`) HEAD against the index. */
export async function gitDiff(
	deviceId: string,
	workspaceId: string,
	path: string,
	staged: boolean
): Promise<GitDiffResult> {
	const diff = await codeV3<GitDiffItem>(
		git("/diff", deviceId, { workspaceId, path, staged: String(staged) }),
		{ badInput: m["code.git.diff_not_shown"]() }
	);
	// Too large to compare: the computer's own sentence, shown where the two sides would be.
	if (diff.large) throw new CodeApiError(diff.reason ?? "", 413, "file_too_large");
	return {
		path: diff.path,
		staged: diff.staged,
		base: diff.before,
		current: diff.after,
		binary: diff.binary,
		newFile: diff.newFile,
		deleted: diff.deleted,
		baseName: diff.comparedWith === "head" ? "HEAD" : "index",
	};
}

export async function gitBranches(deviceId: string, workspaceId: string): Promise<GitBranchResult> {
	return branches(await codeV3<GitBranchesItem>(git("/branches", deviceId, { workspaceId })));
}

async function setStaged(deviceId: string, workspaceId: string, paths: string[], staged: boolean) {
	await codeV3("/workspaces/git/stage", {
		method: "POST",
		body: { computerId: deviceId, workspaceId, paths, staged },
		badInput: "Expected { paths }.",
	});
	return {};
}

export async function gitStage(deviceId: string, workspaceId: string, paths: string[]) {
	return setStaged(deviceId, workspaceId, paths, true);
}

export async function gitUnstage(deviceId: string, workspaceId: string, paths: string[]) {
	return setStaged(deviceId, workspaceId, paths, false);
}

/** A commit that did not happen because a hook failed or ran too long:
 * `output` is the end of what git and the hooks printed. */
export class GitCommitError extends Error {
	constructor(
		message: string,
		readonly reason: "failed" | "timeout",
		readonly output: string
	) {
		super(message);
		this.name = "GitCommitError";
	}
}

/** Commits what is staged; the repository's hooks run (a failing one throws a `GitCommitError`). */
export async function gitCommit(
	deviceId: string,
	workspaceId: string,
	message: string
): Promise<GitCommitResult> {
	try {
		return await apiV3<GitCommitItem>("/workspaces/git/commit", {
			method: "POST",
			body: { computerId: deviceId, workspaceId, message },
		});
	} catch (err) {
		if (err instanceof ApiV3Error && typeof err.details.output === "string") {
			throw new GitCommitError(
				err.message,
				err.details.reason === "timeout" ? "timeout" : "failed",
				err.details.output
			);
		}
		throw codeError(err, m["code.git.message_too_long"]());
	}
}

/** Creates a branch from HEAD and switches to it, or switches to an existing one. */
export async function gitSwitchBranch(
	deviceId: string,
	workspaceId: string,
	action: "create" | "switch",
	name: string
): Promise<GitBranchResult> {
	return branches(
		await codeV3<GitBranchesItem>("/workspaces/git/branches", {
			method: "POST",
			body: { computerId: deviceId, workspaceId, action, name },
			badInput: m["code.git.not_a_branch_name"](),
		})
	);
}
