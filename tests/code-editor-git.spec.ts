/**
 * The /code editor and git panel (ADR 0135 part 4) against a real machine: the
 * real `galopin` supervising a real `opencode serve`, only the LLM and the IdP
 * mocked, like `code-file-search.spec.ts`. The repository is a real one on a
 * real disk, so "the commit exists" is `git log` in it.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright/test";
import { paneButton } from "./codePanes";
import { test, expect, E2E_APP_BASE } from "./fixtures";
import { opencodeAvailable, seedUser, startMachine, type Machine } from "./machineHarness";
import type { Db } from "mongodb";

function git(repo: string, ...args: string[]): string {
	return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

test.describe("the /code editor and git panel", () => {
	test.skip(!opencodeAvailable(), "needs the opencode binary on PATH");
	test.describe.configure({ mode: "serial", timeout: 180_000 });

	let machine: Machine | null = null;

	// eslint-disable-next-line no-empty-pattern
	test.afterEach(async ({}, testInfo) => {
		if (machine && testInfo.status !== testInfo.expectedStatus) {
			writeFileSync(testInfo.outputPath("galopin.log"), machine.logs());
		}
		await machine?.stop();
		machine = null;
	});

	/** Pair a fresh machine whose repo already holds the files these tests search. */
	async function openFiles(page: Page, db: Db, sessionId: string): Promise<Machine> {
		const sub = `e2e-${randomUUID()}`;
		await seedUser(db, sessionId, sub);
		const started = await startMachine({ sub, policy: { fileWrite: "allowed" } });
		machine = started;
		const repo = started.workspace;
		mkdirSync(join(repo, "src"));
		writeFileSync(
			join(repo, "src", "app.ts"),
			"export const alpha = 1;\nfunction a() {\n  return 1;\n}\n"
		);
		writeFileSync(join(repo, "notes.txt"), "first version\n");
		git(repo, "init", "-q"); // the harness already made it a repository: a no-op, and it is safe either way
		git(repo, "config", "user.name", "Ada E2E");
		git(repo, "config", "user.email", "ada@example.test");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "first commit");

		await page.goto(`${E2E_APP_BASE}/code`);
		await page.getByRole("button", { name: "Agents", exact: true }).click();
		await expect(page.getByText(started.name)).toBeVisible({ timeout: 60_000 });
		await page.getByRole("button", { name: "Confirm this computer" }).click();
		await page.getByRole("button", { name: "Add a workspace to this computer" }).click();
		await page.getByLabel("Directory on the computer").fill(repo);
		await page.getByLabel("Title (optional)").fill("repo");
		await page.getByRole("dialog").getByRole("button", { name: "Add workspace" }).click();
		await page.getByRole("button", { name: "Start a session in this workspace" }).click();
		await page.getByRole("button", { name: "Ask", exact: true }).click();
		await page.getByRole("button", { name: "Start session" }).click();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(page.getByRole("combobox")).toBeEnabled({ timeout: 30_000 });

		// The live stream is up once its first response arrives.
		const streaming = page.waitForResponse((r) => r.url().includes("/workspaces/files/events"), {
			timeout: 60_000,
		});
		await (await paneButton(page, "Files", false)).click();
		await expect(page.getByRole("tree", { name: "Workspace files" })).toBeVisible({
			timeout: 30_000,
		});
		expect((await streaming).status()).toBe(200);
		return started;
	}

	const files = (page: Page) => page.getByTestId("code-files");
	const editor = (page: Page) => files(page).locator(".cm-content");
	// Both the strip and the phone switcher are in the page; only one is shown.
	const tab = (page: Page, name: string) =>
		page.locator('[data-testid="file-tab"]:visible', { hasText: name });

	async function openFile(page: Page, name: RegExp | string) {
		await files(page).getByRole("button", { name }).click();
		await expect(page.getByTestId("file-viewer")).toBeVisible({ timeout: 30_000 });
	}

	test("find and replace edits the open file and saves it to disk", async ({
		page,
		db,
		session,
	}) => {
		const m = await openFiles(page, db, session.sessionId);
		await openFile(page, /^notes\.txt/);
		await page.getByTestId("file-edit").click();
		await expect(editor(page)).toHaveAttribute("contenteditable", "true");
		await editor(page).click();
		await page.keyboard.press("ControlOrMeta+f");
		const panel = files(page).locator(".cm-search");
		await expect(panel).toBeVisible();
		await panel.locator("input[name=search]").fill("first");
		await panel.locator("input[name=replace]").fill("second");
		await panel.locator("button[name=replaceAll]").click();
		await expect(editor(page)).toContainText("second version");
		await page.getByTestId("file-save").click();
		await expect(page.getByTestId("file-dirty")).toHaveText("No changes", { timeout: 30_000 });
		expect(readFileSync(join(m.workspace, "notes.txt"), "utf8")).toBe("second version\n");
		// Go to line from the keyboard.
		await editor(page).click();
		await page.keyboard.press("ControlOrMeta+g");
		await expect(files(page).locator(".cm-goto-line input")).toBeVisible();
	});

	test("two tabs: an unsaved marker, the edits survive a switch, and closing asks in the page", async ({
		page,
		db,
		session,
	}) => {
		const m = await openFiles(page, db, session.sessionId);
		await openFile(page, /^notes\.txt/);
		await files(page).getByRole("button", { name: "Back to files" }).click();
		await files(page).getByRole("button", { name: /^src/ }).click();
		await openFile(page, /^app\.ts/);
		await expect(page.locator('[data-testid="file-tab"]:visible')).toHaveCount(2);

		// Edit notes.txt in its tab.
		await tab(page, "notes.txt").getByRole("tab").click();
		await expect(page.getByTestId("file-viewer")).toContainText("first version", {
			timeout: 30_000,
		});
		await page.getByTestId("file-edit").click();
		await editor(page).click();
		await page.keyboard.press("ControlOrMeta+End");
		await page.keyboard.type("unsaved line");
		await expect(tab(page, "notes.txt").getByTestId("file-tab-dirty")).toBeVisible();

		// Compare, then Expand: the pane widens over the chat and the compare is side by side.
		await page.getByTestId("file-compare").click();
		await expect(page.getByTestId("file-compare-view").locator(".cm-editor")).toHaveCount(1);
		await page.getByTestId("file-compare-expand").click();
		await expect(
			page.getByTestId("file-compare-view").locator(".cm-mergeView .cm-editor")
		).toHaveCount(2, { timeout: 30_000 });
		await page.keyboard.press("Escape"); // collapses before it would close
		await expect(page.getByTestId("file-compare-view").locator(".cm-mergeView")).toHaveCount(0);
		await expect(page.getByTestId("code-files")).toBeVisible();
		await page.getByTestId("file-compare").click();

		// Away and back: the text is still there, and the tab is still marked.
		await tab(page, "app.ts").getByRole("tab").click();
		await expect(page.getByTestId("file-viewer")).toContainText("export const alpha", {
			timeout: 30_000,
		});
		await expect(tab(page, "notes.txt").getByTestId("file-tab-dirty")).toBeVisible();
		await expect(tab(page, "app.ts").getByTestId("file-tab-dirty")).toHaveCount(0);
		await tab(page, "notes.txt").getByRole("tab").click();
		await expect(editor(page)).toContainText("unsaved line");
		await expect(page.getByTestId("file-dirty")).toHaveText("Unsaved changes");

		// Close it: a question in the page (no browser dialog), and "keep editing" stays.
		page.on("dialog", () => {
			throw new Error("a browser dialog opened");
		});
		await tab(page, "notes.txt").getByTestId("file-tab-close").click();
		await expect(page.getByTestId("tab-close-prompt")).toBeVisible();
		await page.getByTestId("tab-close-cancel").click();
		await expect(page.getByTestId("tab-close-prompt")).toHaveCount(0);
		await expect(tab(page, "notes.txt")).toBeVisible();
		// "Don't save" closes it and leaves the disk alone.
		await tab(page, "notes.txt").getByTestId("file-tab-close").click();
		await page.getByTestId("tab-close-discard").click();
		await expect(tab(page, "notes.txt")).toHaveCount(0);
		expect(readFileSync(join(m.workspace, "notes.txt"), "utf8")).toBe("first version\n");

		// A tab closes without a question when it has nothing unsaved.
		await tab(page, "app.ts").getByTestId("file-tab-close").click();
		await expect(page.getByTestId("tab-close-prompt")).toHaveCount(0);
		await expect(page.locator('[data-testid="file-tab"]:visible')).toHaveCount(0);

		// And Save in the question saves, then closes.
		await openFile(page, /^notes\.txt/);
		await page.getByTestId("file-edit").click();
		await editor(page).click();
		await page.keyboard.press("ControlOrMeta+End");
		await page.keyboard.type("kept");
		await tab(page, "notes.txt").getByTestId("file-tab-close").click();
		await page.getByTestId("tab-close-save").click();
		await expect(tab(page, "notes.txt")).toHaveCount(0, { timeout: 30_000 });
		expect(readFileSync(join(m.workspace, "notes.txt"), "utf8")).toBe("first version\nkept");
	});

	test("the git panel stages a change and commits it, and creates and switches branches", async ({
		page,
		db,
		session,
	}) => {
		const m = await openFiles(page, db, session.sessionId);
		writeFileSync(join(m.workspace, "notes.txt"), "first version\nsecond line\n");
		writeFileSync(join(m.workspace, "added.txt"), "brand new\n");
		await page.getByTestId("git-open").click();
		const panel = page.getByTestId("git-panel");
		const base = git(m.workspace, "branch", "--show-current");
		await expect(panel.getByTestId("git-branch")).toHaveValue(base, { timeout: 30_000 });
		await expect(panel.getByTestId("git-changes")).toContainText("notes.txt", { timeout: 30_000 });
		await expect(panel.getByTestId("git-changes")).toContainText("added.txt");

		// A file's diff is the compare view; back returns to the list.
		await panel.getByRole("button", { name: "notes.txt", exact: true }).click();
		await expect(page.getByTestId("git-diff").locator(".cm-changedLine").first()).toBeVisible({
			timeout: 30_000,
		});
		await page.getByTestId("git-diff-back").click();

		// Stage one file, commit it with a message.
		await panel.getByRole("button", { name: "Stage notes.txt" }).click();
		await expect(panel.getByTestId("git-staged")).toContainText("notes.txt", { timeout: 30_000 });
		await expect(panel.getByTestId("git-changes")).not.toContainText("notes.txt");
		await panel.getByTestId("git-message").fill("Add a second line");
		// A failing pre-commit hook stops the commit and its output is shown.
		const hook = join(m.workspace, ".git", "hooks", "pre-commit");
		writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
		await panel.getByTestId("git-commit").click();
		await expect(panel.getByTestId("git-hook-output")).toContainText("hook says no", {
			timeout: 30_000,
		});
		expect(git(m.workspace, "log", "--oneline").split("\n")).toHaveLength(1);
		// Fixed: the same commit goes through, and the hook's own output is shown.
		writeFileSync(hook, '#!/bin/sh\necho "hook passed"\n', { mode: 0o755 });
		await panel.getByTestId("git-commit").click();
		await expect(panel.getByTestId("git-notice")).toContainText("Committed", { timeout: 30_000 });
		await expect(panel.getByTestId("git-hook-output")).toContainText("hook passed");
		expect(git(m.workspace, "log", "-1", "--format=%s|%an")).toBe("Add a second line|Ada E2E");
		expect(git(m.workspace, "show", "--stat", "--format=", "HEAD")).toContain("notes.txt");
		expect(git(m.workspace, "show", "--stat", "--format=", "HEAD")).not.toContain("added.txt");
		await expect(panel.getByTestId("git-staged")).toHaveCount(0);
		await expect(panel.getByTestId("git-changes")).toContainText("added.txt");

		// A new branch, made and switched to, then back.
		await panel.getByTestId("git-new-branch").click();
		await panel.getByTestId("git-branch-name").fill("feature/e2e");
		await panel.getByTestId("git-create-branch").click();
		await expect(panel.getByTestId("git-branch")).toHaveValue("feature/e2e", { timeout: 30_000 });
		expect(git(m.workspace, "branch", "--show-current")).toBe("feature/e2e");
		await panel.getByTestId("git-branch").selectOption(base);
		await expect(panel.getByTestId("git-branch")).toHaveValue(base, { timeout: 30_000 });
		// The select shows the pick at once; the repository is what must follow.
		await expect.poll(() => git(m.workspace, "branch", "--show-current")).toBe(base);
	});
});
