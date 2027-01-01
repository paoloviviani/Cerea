/**
 * The /code explorer's search and live refresh (ADR 0135) against a real
 * machine: the real `galopin` supervising a real `opencode serve`, only the
 * LLM and the IdP mocked, like `code-machine-parity.spec.ts`. The files are
 * on a real disk, so "the agent changed a file" is the test writing one.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright/test";
import { paneButton } from "./codePanes";
import { test, expect, E2E_APP_BASE, openComputers, sidebarComputer } from "./fixtures";
import { opencodeAvailable, seedUser, startMachine, type Machine } from "./machineHarness";
import type { Db } from "mongodb";

test.describe("the /code explorer: search and live refresh", () => {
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
		const started = await startMachine({ sub, policy: { fileDeny: ["hidden.key"] } });
		machine = started;
		const repo = started.workspace;
		mkdirSync(join(repo, "src"));
		mkdirSync(join(repo, "ignored"));
		writeFileSync(
			join(repo, "src", "app.ts"),
			"export const alpha = 1;\nexport const needle = 2;\n"
		);
		writeFileSync(join(repo, "notes.txt"), "first version\n");
		writeFileSync(join(repo, ".gitignore"), "ignored/\n");
		writeFileSync(join(repo, "ignored", "hidden.ts"), "const needle = 'ignored';\n");
		writeFileSync(join(repo, "hidden.key"), "needle=denied-secret\n");

		await page.goto(`${E2E_APP_BASE}/code`);
		await openComputers(page);
		await expect(sidebarComputer(page, started.name)).toBeVisible({ timeout: 60_000 });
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

	test("quick open finds a file by a few letters, and never lists an ignored or hidden one", async ({
		page,
		db,
		session,
	}) => {
		await openFiles(page, db, session.sessionId);
		await page.keyboard.press("ControlOrMeta+p");
		const input = page.getByTestId("search-input");
		await expect(input).toBeFocused();
		await input.fill("apts");
		await expect(page.getByTestId("search-file")).toHaveCount(1, { timeout: 30_000 });
		await expect(page.getByTestId("search-file")).toContainText("app.ts");
		await page.getByTestId("search-file").click();
		await expect(page.getByTestId("file-viewer")).toContainText("export const alpha = 1;", {
			timeout: 30_000,
		});
		await expect(page.getByTestId("file-search")).toHaveCount(0);

		// A file git ignores, and one the machine hides, are not offered.
		await page.keyboard.press("ControlOrMeta+p");
		await page.getByTestId("search-input").fill("hidden.ts");
		await expect(page.getByTestId("search-none")).toBeVisible({ timeout: 30_000 });
		// A file it does offer in between, so the next "none" is a new answer.
		await page.getByTestId("search-input").fill("notes");
		await expect(page.getByTestId("search-file")).toHaveCount(1, { timeout: 30_000 });
		await page.getByTestId("search-input").fill("hidden.key");
		await expect(page.getByTestId("search-none")).toBeVisible({ timeout: 30_000 });
	});

	test("search in files finds a line, groups it by file, and opens the file at that line", async ({
		page,
		db,
		session,
	}) => {
		await openFiles(page, db, session.sessionId);
		await page.keyboard.press("ControlOrMeta+Shift+f");
		await page.getByTestId("search-input").fill("needle");
		// Only the real source file: not the ignored one, not the one its owner hides.
		await expect(page.getByTestId("search-group")).toHaveCount(1, { timeout: 30_000 });
		await expect(page.getByTestId("search-group")).toContainText("app.ts");
		await expect(page.getByTestId("file-search")).not.toContainText("denied-secret");
		await expect(page.getByTestId("file-search")).not.toContainText("hidden.ts");
		await page.getByTestId("search-hit").click();
		await expect(page.getByTestId("file-viewer")).toContainText("export const needle = 2;", {
			timeout: 30_000,
		});
		await expect(page.locator(".cm-hit-line")).toHaveText("export const needle = 2;");
		// A pattern search with the case switch.
		await page.keyboard.press("ControlOrMeta+Shift+f");
		await page.getByTestId("search-input").fill("NEEDLE");
		await expect(page.getByTestId("search-hit")).toHaveCount(1, { timeout: 30_000 });
		await page.getByTestId("search-case").click();
		await expect(page.getByTestId("search-none")).toBeVisible({ timeout: 30_000 });
	});

	test("the tree and the open file follow a change made on disk, with no refresh", async ({
		page,
		db,
		session,
	}) => {
		const m = await openFiles(page, db, session.sessionId);
		await files(page)
			.getByRole("button", { name: /^notes\.txt/ })
			.click();
		await expect(page.getByTestId("file-viewer")).toContainText("first version", {
			timeout: 30_000,
		});
		// The agent (here: the test) writes the open file and makes a new one.
		writeFileSync(join(m.workspace, "notes.txt"), "second version, written by the agent\n");
		await expect(page.getByTestId("file-viewer")).toContainText("written by the agent", {
			timeout: 30_000,
		});
		writeFileSync(join(m.workspace, "made-by-agent.txt"), "x\n");
		await files(page).getByRole("button", { name: "Back to files" }).click();
		await expect(files(page).getByRole("button", { name: /^made-by-agent\.txt/ })).toBeVisible({
			timeout: 30_000,
		});
	});

	test("an edited file that changed on disk asks: keep mine saves over it, load theirs drops the edits", async ({
		page,
		db,
		session,
	}) => {
		const m = await openFiles(page, db, session.sessionId);
		const notes = join(m.workspace, "notes.txt");
		const editor = files(page).locator(".cm-content");
		await files(page)
			.getByRole("button", { name: /^notes\.txt/ })
			.click();
		await expect(page.getByTestId("file-viewer")).toContainText("first version", {
			timeout: 30_000,
		});

		async function typeAtEnd(text: string) {
			await page.getByTestId("file-edit").click();
			await expect(editor).toHaveAttribute("contenteditable", "true");
			await editor.click();
			await page.keyboard.press("ControlOrMeta+End");
			await page.keyboard.type(text);
			await expect(page.getByTestId("file-dirty")).toHaveText("Unsaved changes");
		}

		// Keep mine.
		await typeAtEnd("mine");
		writeFileSync(notes, "the agent was here\n");
		await expect(page.getByTestId("file-changed-on-disk")).toBeVisible({ timeout: 30_000 });
		expect(readFileSync(notes, "utf8")).toBe("the agent was here\n"); // nothing overwritten yet
		await page.getByTestId("file-changed-keep").click();
		await expect(page.getByTestId("file-changed-on-disk")).toHaveCount(0);
		await page.getByTestId("file-save").click();
		await expect(page.getByTestId("file-dirty")).toHaveText("No changes", { timeout: 30_000 });
		expect(readFileSync(notes, "utf8")).toBe("first version\nmine");

		// Load theirs.
		await page.getByTestId("file-discard").click();
		await typeAtEnd(" dropped");
		writeFileSync(notes, "changed again\n");
		await expect(page.getByTestId("file-changed-on-disk")).toBeVisible({ timeout: 30_000 });
		await page.getByTestId("file-changed-load").click();
		await expect(page.getByTestId("file-viewer")).toContainText("changed again", {
			timeout: 30_000,
		});
		await expect(page.getByTestId("file-changed-on-disk")).toHaveCount(0);
		expect(readFileSync(notes, "utf8")).toBe("changed again\n");
		expect(existsSync(notes)).toBe(true);
	});
});
