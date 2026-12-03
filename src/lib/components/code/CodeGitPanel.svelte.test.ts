import CodeGitPanel from "./CodeGitPanel.svelte";
import { render } from "vitest-browser-svelte";
import { userEvent } from "@vitest/browser/context";
import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The git panel (ADR 0135 part 4) against a controllable fake of the
 * forwarder: what it shows, what it sends, and what it refuses to offer.
 */
const api = vi.hoisted(() => ({
	gitStatus: vi.fn(),
	gitBranches: vi.fn(),
	gitDiff: vi.fn(),
	gitStage: vi.fn(),
	gitUnstage: vi.fn(),
	gitCommit: vi.fn(),
	gitSwitchBranch: vi.fn(),
}));
vi.mock("$lib/codeApi", () => ({
	...api,
	GitCommitError: class GitCommitError extends Error {
		constructor(
			message: string,
			readonly reason: "failed" | "timeout",
			readonly output: string
		) {
			super(message);
		}
	},
}));

const STATUS = {
	branch: "main",
	head: "abc",
	detached: false,
	truncated: false,
	entries: [
		{ path: "src/staged.ts", x: "M", y: "." },
		{ path: "src/changed.ts", x: ".", y: "M" },
		{ path: "notes.txt", x: "?", y: "?" },
	],
};
const BRANCHES = {
	current: "main",
	detached: false,
	branches: [
		{ name: "feature/x", current: false },
		{ name: "main", current: true },
	],
};

function mount(props: Record<string, unknown> = {}) {
	const onchanged = vi.fn();
	const onopenfile = vi.fn();
	const screen = render(CodeGitPanel, {
		deviceId: "d",
		workspaceId: "ws",
		capable: true,
		writable: true,
		onchanged,
		onopenfile,
		...props,
	});
	return { screen, onchanged, onopenfile };
}

beforeEach(() => {
	for (const fn of Object.values(api)) fn.mockReset();
	api.gitStatus.mockResolvedValue(STATUS);
	api.gitBranches.mockResolvedValue(BRANCHES);
	api.gitStage.mockResolvedValue({});
	api.gitUnstage.mockResolvedValue({});
});

describe("CodeGitPanel", () => {
	it("lists staged files and changes (untracked among them), and the branch", async () => {
		const { screen } = mount();
		await expect.element(screen.getByTestId("git-staged")).toHaveTextContent("src/staged.ts");
		const changes = screen.getByTestId("git-changes");
		await expect.element(changes).toHaveTextContent("src/changed.ts");
		await expect.element(changes).toHaveTextContent("notes.txt");
		await expect.element(screen.getByTestId("git-branch")).toHaveValue("main");
	});

	it("stages and unstages one file, then looks again and tells the pane", async () => {
		const { screen, onchanged } = mount();
		await expect.element(screen.getByTestId("git-changes")).toBeVisible();
		await screen
			.getByTestId("git-changes")
			.getByRole("button", { name: "Stage notes.txt" })
			.click();
		expect(api.gitStage).toHaveBeenCalledWith("d", "ws", ["notes.txt"]);
		await expect.poll(() => onchanged.mock.calls.length).toBe(1);
		await screen
			.getByTestId("git-staged")
			.getByRole("button", { name: "Unstage src/staged.ts" })
			.click();
		expect(api.gitUnstage).toHaveBeenCalledWith("d", "ws", ["src/staged.ts"]);
		expect(api.gitStatus.mock.calls.length).toBeGreaterThanOrEqual(3);
	});

	it("commits with the message, clears it, and says which commit", async () => {
		api.gitCommit.mockResolvedValue({ commit: "1234567890abcdef", summary: "Fix" });
		const { screen } = mount();
		const commit = screen.getByTestId("git-commit");
		await expect.element(commit).toBeDisabled(); // no message yet
		await userEvent.fill(screen.getByTestId("git-message").element(), "Fix the thing");
		await expect.element(commit).toBeEnabled();
		await commit.click();
		expect(api.gitCommit).toHaveBeenCalledWith("d", "ws", "Fix the thing");
		await expect.element(screen.getByTestId("git-notice")).toHaveTextContent("Committed 1234567.");
		await expect.element(screen.getByTestId("git-message")).toHaveValue("");
	});

	it("cannot commit with nothing staged", async () => {
		api.gitStatus.mockResolvedValue({ ...STATUS, entries: [{ path: "a", x: ".", y: "M" }] });
		const { screen } = mount();
		await expect.element(screen.getByTestId("git-message")).toBeVisible();
		await userEvent.fill(screen.getByTestId("git-message").element(), "x");
		await expect.element(screen.getByTestId("git-commit")).toBeDisabled();
	});

	it("shows the machine's refusal of a commit in the panel", async () => {
		api.gitCommit.mockRejectedValue(new Error("git on this computer has no name and email"));
		const { screen } = mount();
		await expect.element(screen.getByTestId("git-message")).toBeVisible();
		await userEvent.fill(screen.getByTestId("git-message").element(), "x");
		await screen.getByTestId("git-commit").click();
		await expect.element(screen.getByTestId("git-error")).toHaveTextContent("no name and email");
	});

	it("creates a branch and switches to an existing one", async () => {
		api.gitSwitchBranch.mockResolvedValue(BRANCHES);
		const { screen } = mount();
		await screen.getByTestId("git-new-branch").click();
		await userEvent.fill(screen.getByTestId("git-branch-name").element(), "feature/y");
		await screen.getByTestId("git-create-branch").click();
		expect(api.gitSwitchBranch).toHaveBeenCalledWith("d", "ws", "create", "feature/y");
		await screen.getByTestId("git-branch").selectOptions("feature/x");
		expect(api.gitSwitchBranch).toHaveBeenCalledWith("d", "ws", "switch", "feature/x");
	});

	it("opens a file's two sides in the compare view and can open the file", async () => {
		api.gitDiff.mockResolvedValue({
			path: "src/changed.ts",
			base: "a\n",
			current: "b\n",
			staged: false,
			binary: false,
			newFile: false,
			deleted: false,
			baseName: "index",
		});
		const { screen, onopenfile } = mount();
		await screen.getByRole("button", { name: "src/changed.ts", exact: true }).click();
		expect(api.gitDiff).toHaveBeenCalledWith("d", "ws", "src/changed.ts", false);
		await expect.element(screen.getByTestId("merge-view")).toBeVisible();
		await expect
			.poll(() => screen.baseElement.querySelector('[data-testid="git-diff"] .cm-changedLine'))
			.not.toBeNull();
		await screen.getByRole("button", { name: "Open file" }).click();
		expect(onopenfile).toHaveBeenCalledWith("src/changed.ts");
		await screen.getByTestId("git-diff-back").click();
		await expect.element(screen.getByTestId("git-changes")).toBeVisible();
	});

	it("only shows when saving is off: no stage, commit or branch controls, and why", async () => {
		const { screen } = mount({ writable: false, blockedNote: "Saving is off on this computer." });
		await expect.element(screen.getByTestId("git-changes")).toBeVisible();
		await expect.element(screen.getByTestId("git-read-only")).toHaveTextContent("Saving is off");
		for (const id of ["git-stage", "git-unstage", "git-commit", "git-new-branch", "git-message"]) {
			expect(screen.baseElement.querySelector(`[data-testid="${id}"]`), id).toBeNull();
		}
		await expect.element(screen.getByTestId("git-branch")).toBeDisabled();
	});

	it("says to update galopin when it has no git, without asking it", async () => {
		const { screen } = mount({ capable: false });
		await expect.element(screen.getByTestId("git-update")).toHaveTextContent("Update galopin");
		expect(api.gitStatus).not.toHaveBeenCalled();
	});

	it("shows the refusal for a folder that is not a repository", async () => {
		api.gitStatus.mockRejectedValue(new Error("This folder is not a git repository"));
		const { screen } = mount();
		await expect
			.element(screen.getByTestId("git-problem"))
			.toHaveTextContent("not a git repository");
	});

	it("shows what a hook printed when it stopped the commit, keeps the message, and tells the pane", async () => {
		const { GitCommitError } = await import("$lib/codeApi");
		api.gitCommit.mockRejectedValue(
			new GitCommitError("the commit did not happen", "failed", "eslint: 2 errors\nsrc/a.ts:1 bad")
		);
		const { screen, onchanged } = mount();
		await expect.element(screen.getByTestId("git-message")).toBeVisible();
		await userEvent.fill(screen.getByTestId("git-message").element(), "My message");
		await screen.getByTestId("git-commit").click();
		const block = screen.getByTestId("git-hook-output");
		await expect.element(block).toBeVisible();
		await expect.element(block).toHaveTextContent("eslint: 2 errors");
		await expect.element(block).toHaveTextContent("A git hook stopped the commit");
		await expect.element(screen.getByTestId("git-message")).toHaveValue("My message");
		// A hook may have rewritten files: the status was read again and the pane told.
		await expect.poll(() => onchanged.mock.calls.length).toBe(1);
		expect(api.gitStatus.mock.calls.length).toBeGreaterThanOrEqual(2);
	});

	it("shows a passing hook's output after the commit", async () => {
		api.gitCommit.mockResolvedValue({ commit: "1234567890", summary: "s", output: "lint ok" });
		const { screen } = mount();
		await expect.element(screen.getByTestId("git-message")).toBeVisible();
		await userEvent.fill(screen.getByTestId("git-message").element(), "m");
		await screen.getByTestId("git-commit").click();
		await expect.element(screen.getByTestId("git-hook-output")).toHaveTextContent("lint ok");
		await expect.element(screen.getByTestId("git-hook-output")).toHaveTextContent("Hook output");
	});
});
