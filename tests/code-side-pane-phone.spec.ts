/* eslint-disable @typescript-eslint/no-non-null-assertion -- boxes the test has just waited for */
/**
 * The /code side pane on a phone (Playwright's Pixel 7 numbers): the Files and Changes
 * panes are the whole screen; Back, in the header and as the browser's own, steps from
 * a file to the file list and then closes; X closes at once and leaves no history behind;
 * unsaved edits are asked about whichever way the pane is left. A real galopin and a real
 * opencode, like code-editor-git.spec.ts. The setup runs at desktop size (pairing is a
 * drawer flow of its own) and the page then becomes the phone: same session, same page.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { devices } from "playwright/test";
import type { Dialog, Page } from "playwright/test";
import { paneButton } from "./codePanes";
import { test, expect, E2E_APP_BASE } from "./fixtures";
import { opencodeAvailable, seedUser, startMachine, type Machine } from "./machineHarness";
import type { Db } from "mongodb";

const PHONE = devices["Pixel 7"];

/**
 * Turns the page into the phone: its size and pixel ratio, mobile layout, touch.
 *
 * A CDP metrics override belongs to the page's current document: a navigation that swaps the renderer
 * (the sign-in redirect a stale session takes, for one) drops it, and the pane then renders as the
 * desktop's side panel (role "complementary") instead of the phone's dialog. The CI failure of the
 * changes test (backlog C268) shows exactly that: an "Agent changes" aside at 1280 px. So the override
 * is applied again after every load, and the call waits until the page really is that wide.
 *
 * The width changes before the app has drawn its phone layout. Until then the header still has the
 * desktop's inline buttons: one looked up there is gone by the time it is clicked. So the call also
 * waits for them to go.
 */
async function becomePhone(page: Page) {
	const cdp = await page.context().newCDPSession(page);
	const apply = async () => {
		await cdp.send("Emulation.setDeviceMetricsOverride", {
			width: PHONE.viewport.width,
			height: PHONE.viewport.height,
			deviceScaleFactor: PHONE.deviceScaleFactor ?? 1,
			mobile: true,
		});
		await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
	};
	await apply();
	page.on("load", () => void apply().catch(() => undefined));
	await expect.poll(() => page.evaluate(() => innerWidth)).toBe(PHONE.viewport.width);
	await expect(page.getByTestId("pane-buttons")).toBeHidden();
}

/** How many history entries the pane holds right now. */
const paneEntries = (page: Page) =>
	page.evaluate(() => {
		// SvelteKit 3 keeps the entry's page state, devalue-serialised, in its metadata.
		const raw = history.state?.["sveltekit:metadata"]?.state as string | undefined;
		if (!raw) return 0;
		const table = JSON.parse(raw) as unknown[];
		const step = (table[0] as { paneStep?: number } | null)?.paneStep;
		return typeof step === "number" ? (table[step] as number) : 0;
	});

function git(repo: string, ...args: string[]) {
	return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

test.describe("the /code side pane on a phone", () => {
	test.skip(!opencodeAvailable(), "needs the opencode binary on PATH");
	test.describe.configure({ mode: "serial", timeout: 240_000 });

	let machine: Machine | null = null;

	// eslint-disable-next-line no-empty-pattern
	test.afterEach(async ({}, testInfo) => {
		if (machine && testInfo.status !== testInfo.expectedStatus) {
			writeFileSync(testInfo.outputPath("galopin.log"), machine.logs());
		}
		await machine?.stop();
		machine = null;
	});

	async function startSession(page: Page, db: Db, sessionId: string): Promise<Machine> {
		const sub = `e2e-${randomUUID()}`;
		await seedUser(db, sessionId, sub);
		const started = await startMachine({ sub, policy: { fileWrite: "allowed" } });
		machine = started;
		const repo = started.workspace;
		mkdirSync(join(repo, "src"));
		writeFileSync(join(repo, "src", "app.ts"), "export const alpha = 1;\n");
		writeFileSync(join(repo, "notes.txt"), "first version\n");
		git(repo, "init", "-q");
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
		return started;
	}

	const pane = (page: Page) => page.getByRole("dialog", { name: "Workspace files" });
	const files = (page: Page) => page.getByTestId("code-files");

	async function openFilesPane(page: Page) {
		await (await paneButton(page, "Files", false)).click();
		await expect(pane(page)).toBeVisible({ timeout: 30_000 });
		await expect(page.getByRole("tree", { name: "Workspace files" })).toBeVisible({
			timeout: 30_000,
		});
	}

	async function openFile(page: Page, name: RegExp) {
		await files(page).getByRole("button", { name }).click();
		await expect(page.getByTestId("file-viewer")).toBeVisible({ timeout: 30_000 });
	}

	test("a file, then the list, then closed: Back and the browser's Back; X leaves no entry behind", async ({
		page,
		db,
		session,
	}) => {
		await startSession(page, db, session.sessionId);
		const agentUrl = page.url();
		await becomePhone(page);
		await openFilesPane(page);

		// The whole screen.
		const vp = PHONE.viewport;
		// (it slides in: wait for it to arrive)
		await expect.poll(async () => (await pane(page).boundingBox())?.x).toBe(0);
		const box = (await pane(page).boundingBox())!;
		expect(box.y).toBe(0);
		expect(box.width).toBe(vp.width);
		expect(box.height).toBe(vp.height);
		expect(await paneEntries(page)).toBe(1);

		// A file is one step in.
		await openFile(page, /^notes\.txt/);
		await expect.poll(() => paneEntries(page)).toBe(2);
		await expect(page.getByTestId("side-pane-header")).toContainText("Files");

		// The browser's Back: the file list, pane still open.
		await page.goBack();
		await expect(page.getByTestId("file-viewer")).toHaveCount(0);
		await expect(page.getByRole("tree", { name: "Workspace files" })).toBeVisible();
		await expect(pane(page)).toBeVisible();
		expect(await paneEntries(page)).toBe(1);

		// The header arrow does the same, one step at a time.
		await openFile(page, /^notes\.txt/);
		await page.getByTestId("side-pane-back").click();
		await expect(page.getByTestId("file-viewer")).toHaveCount(0);
		await expect(pane(page)).toBeVisible();
		await expect.poll(() => paneEntries(page)).toBe(1);

		// Back at the list closes it, and the agent is still where it was.
		await page.goBack();
		await expect(pane(page)).toHaveCount(0);
		await expect(page).toHaveURL(agentUrl);
		expect(await paneEntries(page)).toBe(0);

		// X from inside a file: one tap, nothing left behind.
		await openFilesPane(page);
		await openFile(page, /^notes\.txt/);
		await expect.poll(() => paneEntries(page)).toBe(2);
		await page.getByTestId("side-pane-close").click();
		await expect(pane(page)).toHaveCount(0);
		await expect.poll(() => paneEntries(page)).toBe(0);
		await expect(page).toHaveURL(agentUrl);
		// One more Back leaves the agent for the page before it, not into a stale pane.
		await page.goBack();
		await expect(page).not.toHaveURL(agentUrl);
		await expect(pane(page)).toHaveCount(0);
	});

	test("unsaved edits ask before the pane closes: the X, the arrow and the browser's Back", async ({
		page,
		db,
		session,
	}) => {
		await startSession(page, db, session.sessionId);
		await becomePhone(page);
		await openFilesPane(page);
		await openFile(page, /^notes\.txt/);
		await page.getByTestId("file-edit").click();
		const editor = files(page).locator(".cm-content");
		await expect(editor).toHaveAttribute("contenteditable", "true");
		await editor.click();
		await page.keyboard.press("ControlOrMeta+End");
		await page.keyboard.type("unsaved line");
		await expect(page.getByTestId("file-dirty")).not.toHaveText("No changes");

		const asked: Dialog[] = [];
		let answer: "accept" | "dismiss" = "dismiss";
		page.on("dialog", (d) => {
			asked.push(d);
			void (answer === "accept" ? d.accept() : d.dismiss());
		});

		// A step back inside the pane loses nothing: the edits stay with the file's tab.
		await page.goBack();
		await expect(page.getByTestId("file-viewer")).toHaveCount(0);
		expect(asked).toHaveLength(0);

		// Leaving the pane asks. Keep editing: it stays, and keeps its history entry.
		await page.goBack();
		await expect.poll(() => asked.length).toBe(1);
		await expect(pane(page)).toBeVisible();
		await expect.poll(() => paneEntries(page)).toBe(1);

		// The arrow and the X ask the same.
		await page.getByTestId("side-pane-back").click();
		await expect.poll(() => asked.length).toBe(2);
		await expect(pane(page)).toBeVisible();
		await page.getByTestId("side-pane-close").click();
		await expect.poll(() => asked.length).toBe(3);
		await expect(pane(page)).toBeVisible();
		expect(await paneEntries(page)).toBe(1);

		// Leave anyway: it closes and the entry goes with it.
		answer = "accept";
		await page.goBack();
		await expect.poll(() => asked.length).toBe(4);
		await expect(pane(page)).toHaveCount(0);
		await expect.poll(() => paneEntries(page)).toBe(0);
	});

	test("the changes of a turn: a file, then the list, then closed", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const started = await startSession(page, db, session.sessionId);
		const ws = started.workspace;
		await mockOpenAI.setDefaultScenario({
			toolCalls: [
				{
					id: "call_edit",
					name: "bash",
					arguments: JSON.stringify({
						command: "printf 'second version\\n' > notes.txt && echo created > c.txt",
						description: "edit the files",
					}),
				},
			],
			content: ["Edited", " the", " files", "."],
			chunkDelayMs: 10,
			finishReason: "stop",
			toolCallsOnce: true,
		});
		void ws;
		await page.getByRole("combobox").fill("edit the files");
		await page.getByRole("button", { name: "Send message" }).click();
		await expect(page.getByLabel("Chat messages").getByTestId("approval-title")).toBeVisible({
			timeout: 60_000,
		});
		await page.getByLabel("Chat messages").getByRole("button", { name: "Allow once" }).click();
		await expect(page.getByLabel("Chat messages").getByText("Edited the files.")).toBeVisible({
			timeout: 60_000,
		});
		await becomePhone(page);

		await (await paneButton(page, "Changes", false)).click();
		const changes = page.getByRole("dialog", { name: "Agent changes" });
		await expect(changes).toBeVisible({ timeout: 30_000 });
		await expect(page.getByTestId("review-file").first()).toBeVisible({ timeout: 30_000 });
		await page.getByTestId("review-file").filter({ hasText: "notes.txt" }).click();
		await expect(page.getByTestId("review-file-view")).toBeVisible();
		await expect.poll(() => paneEntries(page)).toBe(2);
		// The file sheet is inside the pane now, under its header: Back and X stay in reach.
		await expect(page.getByTestId("side-pane-back")).toBeVisible();
		await expect(page.getByTestId("review-back")).toBeHidden();

		await page.goBack();
		await expect(page.getByTestId("review-file-view")).toHaveCount(0);
		await expect(changes).toBeVisible();
		await expect.poll(() => paneEntries(page)).toBe(1);
		await page.goBack();
		await expect(changes).toHaveCount(0);
		await expect.poll(() => paneEntries(page)).toBe(0);
	});
});
