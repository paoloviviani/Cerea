/** Git in a workspace (`/api/v3/workspaces/git`). */
import { z } from "zod";
import { GIT_LIMITS } from "#lib/codeContract.ts";
import { COMPUTER_CALL_ERRORS, computerId } from "./agentCommon.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { NOT_AN_OPTION, notAnOption } from "./gitValue.ts";
import { openEnum } from "./schema.ts";
import { workspaceId } from "./workspaces.ts";

/** The computer refuses these too; a path that tries to leave the workspace is not sent to it. */
const filePath = z
	.string()
	.min(1)
	.max(GIT_LIMITS.path)
	.refine(
		(path) => !path.startsWith("/") && !/[\\\0]/.test(path) && !path.split("/").includes(".."),
		"Expected a path inside the workspace."
	)
	.describe("A file, relative to the workspace, with `/` between folders.");

const CHANGES = [
	"added",
	"modified",
	"deleted",
	"renamed",
	"copied",
	"type_changed",
] as const satisfies readonly string[];

const change = z
	.object({
		path: z.string(),
		origPath: z
			.string()
			.optional()
			.describe("Where a renamed or copied file was. To unstage a rename, send it too."),
		staged: openEnum(CHANGES, "What the next commit holds. Absent when nothing.").optional(),
		unstaged: openEnum(
			[...CHANGES, "untracked"],
			"What is changed and not staged. Absent when nothing."
		).optional(),
		conflicted: z.boolean().describe("A merge left it unresolved; neither side is said."),
	})
	.meta({ id: "GitChange" });

export type GitChangeItem = z.infer<typeof change>;

const status = z
	.object({
		branch: z.string().optional().describe("Absent when no branch is checked out."),
		detached: z.boolean(),
		head: z.string().optional().describe("The current commit; absent before the first one."),
		changes: z.array(change),
		truncated: z.boolean().describe("There are more changes than are listed."),
	})
	.meta({ id: "GitStatus" });

export type GitStatusItem = z.infer<typeof status>;

const diff = z
	.object({
		path: z.string(),
		staged: z.boolean(),
		comparedWith: openEnum(["index", "head"], "What `before` is taken from.").describe(
			"Staged: the current commit against what is staged. Otherwise: what is staged against the file."
		),
		before: z
			.string()
			.describe("Empty when there is nothing to compare from, and when `binary` or `large`."),
		after: z
			.string()
			.describe("Empty when there is nothing to compare with, and when `binary` or `large`."),
		binary: z.boolean(),
		newFile: z
			.boolean()
			.describe(
				"`before` found no file at this path, which does not say the file is new: see the summary of the call."
			),
		deleted: z
			.boolean()
			.describe(
				"`after` found no file at this path, which does not say the file is deleted: see the summary of the call."
			),
		large: z
			.boolean()
			.describe(
				"A side is over 1 MiB, so neither is sent, and `binary`, `newFile` and `deleted` are false whatever the file is."
			),
		reason: z.string().optional().describe("When `large`: what the computer said."),
	})
	.meta({ id: "GitDiff" });

export type GitDiffItem = z.infer<typeof diff>;

const branches = z
	.object({
		current: z.string().optional().describe("Absent when no branch is checked out."),
		detached: z.boolean(),
		branches: z
			.array(z.object({ name: z.string(), current: z.boolean() }).meta({ id: "GitBranch" }))
			.describe("The local branches, at most 500."),
	})
	.meta({ id: "GitBranches" });

export type GitBranchesItem = z.infer<typeof branches>;

const commit = z
	.object({
		commit: z.string().describe("The new commit."),
		summary: z.string().describe("The first line of its message."),
		output: z.string().optional().describe("What the repository's hooks printed."),
	})
	.meta({ id: "GitCommit" });

export type GitCommitItem = z.infer<typeof commit>;

const flag = z
	.enum(["true", "false"])
	.transform((value) => value === "true")
	.optional();

const where = { computerId, workspaceId };

const RETRY =
	" After `computer_did_not_answer` it may still be running, or be done: read the status again before trying again.";

const common = {
	area: "agents",
	access: "user",
	recentSignIn: true,
	errors: COMPUTER_CALL_ERRORS,
} as const;

export const getGitStatusEndpoint = defineEndpoint({
	...common,
	name: "getGitStatus",
	method: "GET",
	path: "/api/v3/workspaces/git",
	summary:
		"The branch and the changed files. The workspace must be the top folder of a git repository (`invalid_request` otherwise, as for every git call).",
	query: z.object(where),
	response: status,
});

export const getGitDiffEndpoint = defineEndpoint({
	...common,
	name: "getGitDiff",
	method: "GET",
	path: "/api/v3/workspaces/git/diff",
	summary:
		"Both sides of one changed file, as text. What happened to the file is in `GET /workspaces/git`: rely on that, not on `newFile` and `deleted`, which mean nothing when `binary` or `large` (both false) or when the status says `conflicted` (with `staged` false, `after` is the file with its conflict marks). The new path of a staged rename or copy reads as `newFile`. A path with no file on either side is `not_found`, but with `staged` true it answers 200 with `newFile` and `deleted` both true.",
	query: z.object({
		...where,
		path: filePath,
		staged: flag.describe("True for what is staged; the file as it is when absent."),
	}),
	response: diff,
});

export const listGitBranchesEndpoint = defineEndpoint({
	...common,
	name: "listGitBranches",
	method: "GET",
	path: "/api/v3/workspaces/git/branches",
	summary: "The local branches.",
	query: z.object(where),
	response: branches,
});

export const stageGitFilesEndpoint = defineEndpoint({
	...common,
	name: "stageGitFiles",
	method: "POST",
	path: "/api/v3/workspaces/git/stage",
	summary:
		"Stage files, or take them out of the next commit. Nothing on disk changes. Name files: a folder is refused with `invalid_request` (an older galopin takes everything in it). To unstage a renamed file, send its `path` and its `origPath`; to stage further changes to it, send `path` only." +
		RETRY,
	status: 204,
	body: z.object({
		...where,
		paths: z.array(filePath).min(1).max(GIT_LIMITS.paths),
		staged: z.boolean().describe("True stages the files, false unstages them."),
	}),
	response: z.undefined(),
});

export const commitGitEndpoint = defineEndpoint({
	...common,
	name: "commitGit",
	method: "POST",
	path: "/api/v3/workspaces/git/commit",
	summary:
		"Commit what is staged, as the git user of the computer; its hooks run, for up to 2 minutes. `commit_failed`: `details.output` is what they printed, `details.reason` is `failed` or `timeout`." +
		RETRY,
	errors: [...COMPUTER_CALL_ERRORS, "commit_failed"],
	body: z.object({ ...where, message: z.string().min(1).max(GIT_LIMITS.message) }),
	response: commit,
});

export const changeGitBranchEndpoint = defineEndpoint({
	...common,
	name: "changeGitBranch",
	method: "POST",
	path: "/api/v3/workspaces/git/branches",
	summary:
		"Make a branch from the current commit and switch to it, or switch to one. A switch that would overwrite changes is refused." +
		RETRY,
	body: z.object({
		...where,
		action: z.enum(["create", "switch"]),
		name: z.string().min(1).max(GIT_LIMITS.name).refine(notAnOption, NOT_AN_OPTION),
	}),
	response: branches,
});

export const gitEndpoints: readonly Endpoint[] = [
	getGitStatusEndpoint,
	getGitDiffEndpoint,
	listGitBranchesEndpoint,
	stageGitFilesEndpoint,
	commitGitEndpoint,
	changeGitBranchEndpoint,
];
