import { afterEach, describe, expect, it, vi } from "vitest";
import {
	archiveWorkspace,
	createWorkspace,
	listWorkspaces,
	renameWorkspace,
	suggestWorkspaceDirectories,
} from "#lib/code/files.ts";
import { CodeApiError } from "#lib/code/client.ts";
import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { answers, problem, stubFetch } from "#lib/code/__tests__/fetch.ts";

afterEach(() => vi.unstubAllGlobals());

const ws = (id: string) => ({
	id,
	name: id,
	path: `/w/${id}`,
	createdAt: "2026-01-01T00:00:00Z",
	isGitRepo: false,
});

const refusal = async (promise: Promise<unknown>) => {
	const err = await promise.catch((e: unknown) => e);
	expect(err).toBeInstanceOf(CodeApiError);
	return err as CodeApiError;
};

describe("workspaces over /api/v3", () => {
	it("reads every page", async () => {
		const calls = stubFetch(
			answers({ items: [ws("a")], nextCursor: "c1" }),
			answers({ items: [ws("b")], nextCursor: null })
		);
		expect((await listWorkspaces("d1")).workspaces.map((w) => w.id)).toEqual(["a", "b"]);
		expect(calls.map((c) => c.url)).toEqual([
			"/api/v3/workspaces?computerId=d1&limit=200",
			"/api/v3/workspaces?computerId=d1&limit=200&cursor=c1",
		]);
	});

	it("suggests folders, keeping the mark of one that only leads on", async () => {
		const items = [{ path: "/srv", name: "srv", isGitRepo: false, leadsToRoot: true }];
		const calls = stubFetch(answers({ items }));
		expect(await suggestWorkspaceDirectories("d1", "/s")).toEqual({ directories: items });
		expect(calls[0].url).toBe("/api/v3/workspaces/folders?computerId=d1&prefix=%2Fs");
	});

	it("opens a folder, and words a path off the contract as before", async () => {
		const calls = stubFetch(
			answers(ws("a"), 201),
			problem(400, "invalid_request", "The request does not match.", { fields: ["body.path"] }),
			problem(403, "refused_by_computer", "outside the workspace roots")
		);
		expect((await createWorkspace("d1", { path: "/w/a" })).workspace.id).toBe("a");
		expect(calls[0].body).toEqual({ computerId: "d1", path: "/w/a" });
		expect((await refusal(createWorkspace("d1", { path: "a" }))).message).toBe(
			"Enter the full path of a folder on the computer."
		);
		expect((await refusal(createWorkspace("d1", { path: "/etc" }))).message).toBe(
			"outside the workspace roots"
		);
	});

	it("says a branch or base off the contract is not a branch name", async () => {
		const bad = (field: string) =>
			problem(400, "invalid_request", "The request does not match.", { fields: [field] });
		stubFetch(bad("body.worktree.branch"), bad("body.worktree.base"), bad("body.title"));
		const make = () => createWorkspace("d1", { worktree: { from: "w", branch: "-x" } });
		for (const sentence of [
			"That is not a branch name.",
			"That is not a branch name.",
			"Could not create the workspace.",
		]) {
			expect((await refusal(make())).message).toBe(sentence);
		}
	});

	it("does not ask the computer to record no name", async () => {
		const calls = stubFetch(answers({ ...ws("a"), name: "New" }));
		expect(await renameWorkspace("d1", "a", null)).toEqual({ title: null });
		expect(calls).toHaveLength(0);
		expect(await renameWorkspace("d1", "a", "New")).toEqual({ title: "New" });
		expect(calls[0].method).toBe("PATCH");
	});

	it("archives, and shows git's words when a worktree is kept", async () => {
		const calls = stubFetch(
			new Response(null, { status: 204 }),
			problem(409, "worktree_has_changes", "Send `force` to remove it.", {
				details: { output: "fatal: contains modified files, use --force" },
			})
		);
		expect(await archiveWorkspace("d1", "a")).toEqual({ ok: true });
		expect(calls[0]).toMatchObject({
			method: "DELETE",
			url: "/api/v3/workspaces?computerId=d1&workspaceId=a",
		});
		const err = await refusal(archiveWorkspace("d1", "a", { removeWorktree: true }));
		expect(err.message).toBe("fatal: contains modified files, use --force");
		expect(calls[1].url).toContain("removeWorktree=true");
	});

	it("shows the one card for a sign-in that is too old", async () => {
		stubFetch(problem(401, "reauth_required", "Your sign-in is too old for this."));
		const err = await refusal(listWorkspaces("d1"));
		expect([err.status, err.message]).toEqual([
			401,
			"Your sign-in is older than 7 days. Sign in again.",
		]);
		expect(codeReauth.required).toBe(true);
	});
});
