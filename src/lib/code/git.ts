/** The git panel's calls, from a page. */

import type {
	GitBranchResult,
	GitCommitResult,
	GitDiffResult,
	GitStatusResult,
} from "#lib/types/machineProtocol.ts";
import superjson from "superjson";
import {
	gitBranch as gitBranchEntry,
	gitBranches as gitBranchesEntry,
	gitCommit as gitCommitEntry,
	gitDiff as gitDiffEntry,
	gitStage as gitStageEntry,
	gitStatus as gitStatusEntry,
	gitUnstage as gitUnstageEntry,
} from "#lib/codeContract.ts";
import { call, request, unwrap } from "#lib/code/client.ts";

// -- The small git panel (git.*, §9.3, ADR 0135) ----------------------------------

/** Changed, staged and untracked files plus the branch. A folder that is not a
 * git repository answers 400 with a plain message; a galopin without the `git`
 * capability answers 403 (`CodeApiError.status`). */
export async function gitStatus(deviceId: string, workspaceId: string): Promise<GitStatusResult> {
	return call(gitStatusEntry, { params: { id: workspaceId }, query: { device: deviceId } });
}

/** The two sides of one file as text: the index against the working file, or
 * (`staged`) HEAD against the index. */
export async function gitDiff(
	deviceId: string,
	workspaceId: string,
	path: string,
	staged: boolean
): Promise<GitDiffResult> {
	return call(gitDiffEntry, {
		params: { id: workspaceId },
		query: { device: deviceId, path, staged: String(staged) },
	});
}

export async function gitBranches(deviceId: string, workspaceId: string): Promise<GitBranchResult> {
	return call(gitBranchesEntry, { params: { id: workspaceId }, query: { device: deviceId } });
}

export async function gitStage(deviceId: string, workspaceId: string, paths: string[]) {
	return call(gitStageEntry, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { paths },
	});
}

export async function gitUnstage(deviceId: string, workspaceId: string, paths: string[]) {
	return call(gitUnstageEntry, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { paths },
	});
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
	const response = await request(gitCommitEntry, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { message },
	});
	if (response.status === 400) {
		const text = await response.clone().text();
		try {
			const body = superjson.parse<{ message?: string; reason?: string; output?: string }>(text);
			if (body && typeof body.output === "string") {
				throw new GitCommitError(
					body.message ?? "The commit did not happen.",
					body.reason === "timeout" ? "timeout" : "failed",
					body.output
				);
			}
		} catch (err) {
			if (err instanceof GitCommitError) throw err;
			/* not ours: the generic error below */
		}
	}
	return unwrap(response);
}

/** Creates a branch from HEAD and switches to it, or switches to an existing one. */
export async function gitSwitchBranch(
	deviceId: string,
	workspaceId: string,
	action: "create" | "switch",
	name: string
): Promise<GitBranchResult> {
	return call(gitBranchEntry, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { action, name },
	});
}
