/** Workspaces on the user's computers (`/api/v3/workspaces`). */
import { z } from "zod";
import { isAbsoluteMachinePath, WORKSPACE_LIMITS } from "#lib/codeContract.ts";
import { codeId, COMPUTER_CALL_ERRORS, computerId } from "./agentCommon.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { NOT_AN_OPTION, notAnOption } from "./gitValue.ts";
import { pageOf, pageQuery } from "./pagination.ts";

export const workspaceId = codeId.describe("The workspace, from `GET /workspaces`.");

const workspace = z
	.object({
		id: z.string(),
		name: z.string(),
		path: z.string().describe("The folder, on the computer."),
		createdAt: z.string(),
		isGitRepo: z.boolean(),
		worktreeOf: z
			.string()
			.optional()
			.describe("For a git worktree: the workspace it was made from."),
		branch: z.string().optional().describe("For a git worktree: the branch it was made on."),
	})
	.meta({ id: "Workspace" });

export type WorkspaceItem = z.infer<typeof workspace>;

const folder = z
	.object({
		path: z.string(),
		name: z.string(),
		isGitRepo: z.boolean(),
		leadsToRoot: z.boolean().optional().meta({
			description:
				"True for a folder on the way to the folders the computer allows. It can be listed further, but not opened as a workspace.",
		}),
	})
	.meta({ id: "WorkspaceFolder" });

export type WorkspaceFolderItem = z.infer<typeof folder>;

const title = z.string().trim().max(WORKSPACE_LIMITS.title);
const branch = z
	.string()
	.trim()
	.min(1)
	.max(WORKSPACE_LIMITS.branch)
	.refine(notAnOption, NOT_AN_OPTION);

const RETRY =
	" After `computer_did_not_answer` it may still be running, or be done: list the workspaces before trying again.";

const common = {
	area: "agents",
	access: "user",
	recentSignIn: true,
	errors: COMPUTER_CALL_ERRORS,
} as const;

export const listWorkspacesEndpoint = defineEndpoint({
	...common,
	name: "listWorkspaces",
	method: "GET",
	path: "/api/v3/workspaces",
	summary: "The folders opened on a computer.",
	query: z.object({ computerId, ...pageQuery(100, 200) }),
	response: pageOf(workspace),
});

export const openWorkspaceEndpoint = defineEndpoint({
	...common,
	name: "openWorkspace",
	method: "POST",
	path: "/api/v3/workspaces",
	summary:
		"Open a folder (`path`), or make a git worktree of a workspace and open it (`worktree`): send exactly one. `refused_by_computer`: the computer will not open it, or git would not make the worktree; `detail` says why." +
		RETRY,
	status: 201,
	body: z
		.object({
			computerId,
			path: z
				.string()
				.trim()
				.min(1)
				.max(WORKSPACE_LIMITS.path)
				.refine(isAbsoluteMachinePath, "Expected an absolute path on the computer.")
				.optional()
				.describe("An absolute path on the computer."),
			worktree: z
				.object({
					from: z
						.string()
						.trim()
						.min(1)
						.max(WORKSPACE_LIMITS.from)
						.describe("The workspace of the repository."),
					branch: branch.describe("The new branch, which also names the worktree's folder."),
					base: branch.optional().describe("What the branch starts from; the current commit."),
				})
				.optional(),
			title: title
				.optional()
				.describe(
					"With `path` only: the name shown, the folder's when absent. A worktree is named after its branch."
				),
		})
		.refine((body) => (body.path === undefined) !== (body.worktree === undefined), {
			message: "Send path or worktree, not both.",
		})
		.refine((body) => body.worktree === undefined || body.title === undefined, {
			message: "A worktree is named after its branch.",
			path: ["title"],
		}),
	response: workspace,
});

export const updateWorkspaceEndpoint = defineEndpoint({
	...common,
	name: "updateWorkspace",
	method: "PATCH",
	path: "/api/v3/workspaces",
	summary: "Rename a workspace. The folder on the computer keeps its name." + RETRY,
	body: z.object({ computerId, workspaceId, name: title.min(1) }),
	response: workspace,
});

const flag = z
	.enum(["true", "false"])
	.transform((value) => value === "true")
	.optional();

export const archiveWorkspaceEndpoint = defineEndpoint({
	...common,
	name: "archiveWorkspace",
	method: "DELETE",
	path: "/api/v3/workspaces",
	summary:
		"Archive a workspace: it leaves the list, and its folder stays unless `removeWorktree` is true. Removing a worktree deletes the files git ignores in it (a `.env`, build output) without asking and without `force`: `worktree_has_changes` is only about changes and new files that git does not ignore. A worktree with submodules is not removed without `force`: git refuses, which arrives as `upstream_error` with its own words in `detail`; `force` also deletes the submodules' folders and the commits in them that were never pushed, so ask the user first." +
		RETRY,
	status: 204,
	errors: [...COMPUTER_CALL_ERRORS, "worktree_has_changes"],
	query: z.object({
		computerId,
		workspaceId,
		removeWorktree: flag.describe(
			"For a worktree: also delete its folder, with the files git ignores in it (such as `.env`), which are lost without a warning. The branch stays."
		),
		force: flag.describe(
			"With `removeWorktree`: delete it even with changes or new files that are not committed, which are lost. Without it that answers `worktree_has_changes`: ask the user first."
		),
	}),
	response: z.undefined(),
});

export const suggestWorkspaceFoldersEndpoint = defineEndpoint({
	...common,
	name: "suggestWorkspaceFolders",
	method: "GET",
	path: "/api/v3/workspaces/folders",
	summary:
		"Folders on a computer that start with what was typed, to choose one to open. At most 20, with no further pages: type more of the name to narrow them.",
	query: z.object({
		computerId,
		prefix: z
			.string()
			.max(WORKSPACE_LIMITS.folderPrefix)
			.optional()
			.describe(
				"The start of a path; `~` is the home folder, which is also what nothing lists. A trailing slash lists inside the folder."
			),
	}),
	response: z.object({ items: z.array(folder).describe("At most 20.") }),
});

export const workspaceEndpoints: readonly Endpoint[] = [
	listWorkspacesEndpoint,
	openWorkspaceEndpoint,
	updateWorkspaceEndpoint,
	archiveWorkspaceEndpoint,
	suggestWorkspaceFoldersEndpoint,
];
