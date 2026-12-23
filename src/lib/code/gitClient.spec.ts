import { afterEach, describe, expect, it, vi } from "vitest";
import {
	GitCommitError,
	gitBranches,
	gitCommit,
	gitDiff,
	gitStage,
	gitStatus,
	gitSwitchBranch,
	gitUnstage,
} from "#lib/code/git.ts";
import { gitChangeGroups } from "#lib/utils/codeGit.ts";
import { answers, problem, stubFetch } from "#lib/code/__tests__/fetch.ts";

afterEach(() => vi.unstubAllGlobals());

const failure = (promise: Promise<unknown>) => promise.catch((e: unknown) => e as Error);

describe("git over /api/v3", () => {
	it("reads the changes into the panel's staged and changed lists", async () => {
		stubFetch(
			answers({
				detached: true,
				truncated: false,
				changes: [
					{ path: "a", staged: "added", unstaged: "modified", conflicted: false },
					{ path: "b", unstaged: "untracked", conflicted: false },
					{ path: "c", conflicted: true },
					{ path: "d", staged: "renamed", origPath: "o", conflicted: false },
					{ path: "e", unstaged: "deleted", conflicted: false },
				],
			})
		);
		const status = await gitStatus("d1", "w1");
		expect(status.branch).toBe("");
		expect(gitChangeGroups(status.entries)).toEqual({
			staged: [
				{ path: "a", letter: "A" },
				{ path: "d", letter: "R" },
			],
			changes: [
				{ path: "a", letter: "M" },
				{ path: "b", letter: "?" },
				{ path: "c", letter: "U" },
				{ path: "e", letter: "D" },
			],
		});
	});

	it("gives a diff its two sides, and says why a large one has none", async () => {
		const side = { staged: true, binary: false, newFile: false, deleted: false };
		const calls = stubFetch(
			answers({
				...side,
				path: "a",
				comparedWith: "head",
				before: "1",
				after: "2",
				large: false,
			}),
			answers({
				...side,
				path: "a",
				comparedWith: "head",
				before: "",
				after: "",
				large: true,
				reason: "too large: a file is compared up to 1048576 bytes",
			})
		);
		expect(await gitDiff("d1", "w1", "a", true)).toMatchObject({
			base: "1",
			current: "2",
			baseName: "HEAD",
		});
		expect(calls[0].url).toBe(
			"/api/v3/workspaces/git/diff?computerId=d1&workspaceId=w1&path=a&staged=true"
		);
		expect(((await failure(gitDiff("d1", "w1", "a", true))) as Error).message).toBe(
			"too large: a file is compared up to 1048576 bytes"
		);
	});

	it("stages and unstages through one call, and lists and switches branches", async () => {
		const list = { detached: true, branches: [{ name: "main", current: false }] };
		const calls = stubFetch(
			new Response(null, { status: 204 }),
			new Response(null, { status: 204 }),
			answers(list),
			answers({ ...list, current: "main", detached: false })
		);
		await gitStage("d1", "w1", ["a"]);
		await gitUnstage("d1", "w1", ["a"]);
		expect(calls.map((c) => (c.body as { staged: boolean }).staged)).toEqual([true, false]);
		expect((await gitBranches("d1", "w1")).current).toBe("");
		expect((await gitSwitchBranch("d1", "w1", "switch", "main")).current).toBe("main");
	});

	it("carries a failed hook's output, and leaves other refusals their sentence", async () => {
		stubFetch(
			problem(409, "commit_failed", "the pre-commit hook failed", {
				details: { output: "lint: 2 errors", reason: "timeout" },
			}),
			problem(504, "computer_did_not_answer", "the computer did not answer in time")
		);
		const hook = (await failure(gitCommit("d1", "w1", "m"))) as GitCommitError;
		expect(hook).toBeInstanceOf(GitCommitError);
		expect([hook.message, hook.reason, hook.output]).toEqual([
			"the pre-commit hook failed",
			"timeout",
			"lint: 2 errors",
		]);
		const silent = (await failure(gitCommit("d1", "w1", "m"))) as Error;
		expect(silent).not.toBeInstanceOf(GitCommitError);
		expect(silent.message).toBe("the computer did not answer in time");
	});

	it("words what was typed off the contract for a user", async () => {
		const bad = (field: string) =>
			problem(400, "invalid_request", "The request does not match.", { fields: [field] });
		stubFetch(bad("body.name"), bad("body.message"), bad("query.path"));
		expect(((await failure(gitSwitchBranch("d", "w", "create", "-x"))) as Error).message).toBe(
			"That is not a branch name."
		);
		expect(((await failure(gitCommit("d", "w", "long"))) as Error).message).toBe(
			"That commit message is too long."
		);
		expect(((await failure(gitDiff("d", "w", "a\\b", false))) as Error).message).toBe(
			"The changes in this file cannot be shown."
		);
	});
});
