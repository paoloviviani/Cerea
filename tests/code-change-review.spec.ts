/**
 * The /code change review, end to end with nothing stubbed between the browser and the engine
 * (backlog C221): a real galopin supervising a real opencode, whose LLM is the hermetic mock. One agent
 * turn changes two tracked files (one of them in two places) and creates a third, all by a shell
 * command (no edit-tool event: the list must come from git around the turn); Review changes lists
 * them with hunks; Revert one hunk puts the file back on disk; a revert over a concurrent change is a
 * conflict that writes nothing; Ask about this puts a quoted block in the composer, unsent.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test, expect, E2E_APP_BASE } from "./fixtures";
import { opencodeAvailable, seedUser, startMachine, type Machine } from "./machineHarness";

const A_BEFORE = Array.from({ length: 12 }, (_, i) => `line ${String(i + 1).padStart(2, "0")}`);
const A_AFTER = A_BEFORE.map((l) =>
	l === "line 02" ? "LINE 02 (edited)" : l === "line 11" ? "LINE 11 (edited)" : l
);
const lines = (l: string[]) => l.join("\n") + "\n";

test.describe("change review", () => {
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

	test("review a turn's changes, revert a hunk, hit a conflict, ask about a line", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const sub = `e2e-${randomUUID()}`;
		await seedUser(db, session.sessionId, sub);
		machine = await startMachine({ sub, policy: { fileWrite: "allowed" } });
		const ws = machine.workspace;
		writeFileSync(join(ws, "a.txt"), lines(A_BEFORE));
		writeFileSync(join(ws, "b.txt"), "bee\n");
		execFileSync("git", ["add", "-A"], { cwd: ws });
		execFileSync(
			"git",
			["-c", "user.email=e2e@example.org", "-c", "user.name=e2e", "commit", "-q", "-m", "seed"],
			{ cwd: ws }
		);

		await mockOpenAI.setDefaultScenario({
			toolCalls: [
				{
					id: "call_review",
					name: "bash",
					arguments: JSON.stringify({
						command:
							"sed -i -e 's/^line 02$/LINE 02 (edited)/' -e 's/^line 11$/LINE 11 (edited)/' a.txt && printf 'bee\\nbuzz\\n' > b.txt && echo created > c.txt",
						description: "edit the files",
					}),
				},
			],
			content: ["Edited", " the", " files", "."],
			chunkDelayMs: 10,
			finishReason: "stop",
			toolCallsOnce: true,
		});

		// ── Pair, add the workspace, start a session ───────────────────────────
		await page.goto(`${E2E_APP_BASE}/code`);
		await page.getByRole("button", { name: "Agents", exact: true }).click();
		await expect(page.getByText(machine.name)).toBeVisible({ timeout: 60_000 });
		await page.getByRole("button", { name: "Confirm this computer" }).click();
		await page.getByRole("button", { name: "Add a workspace to this computer" }).click();
		await page.getByLabel("Directory on the computer").fill(ws);
		await page.getByLabel("Title (optional)").fill("repo");
		await page.getByRole("dialog").getByRole("button", { name: "Add workspace" }).click();
		await expect(page.getByRole("link", { name: /^repo/ })).toBeVisible();
		await page.getByRole("button", { name: "Start a session in this workspace" }).click();
		await page.getByRole("button", { name: "Ask", exact: true }).click();
		await page.getByRole("button", { name: "Start session" }).click();
		await expect(page.getByRole("dialog")).toHaveCount(0);

		// ── The turn: a shell command edits two files and creates one ──────────
		const box = page.getByRole("combobox");
		await box.fill("edit the files");
		await page.getByRole("button", { name: "Send message" }).click();
		await expect(page.getByLabel("Chat messages").getByTestId("approval-title")).toBeVisible({
			timeout: 60_000,
		});
		await page.getByLabel("Chat messages").getByRole("button", { name: "Allow once" }).click();
		await expect(page.getByLabel("Chat messages").getByText("Edited the files.")).toBeVisible({
			timeout: 60_000,
		});
		expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe(lines(A_AFTER));

		// ── Review changes: the turn's three files, from git ──────────────────
		const answer = page.getByLabel("Chat messages").getByText("Edited the files.");
		await answer.hover();
		await page.getByTestId("review-changes").click();
		const files = page.getByTestId("review-file");
		await expect(files).toHaveCount(3, { timeout: 30_000 });
		await expect(page.getByTestId("review-file").filter({ hasText: "a.txt" })).toContainText("+2");
		await expect(page.getByTestId("review-file").filter({ hasText: "a.txt" })).toContainText("−2");
		await expect(page.getByTestId("review-file").filter({ hasText: "c.txt" })).toContainText("New");
		// Looking changes nothing on disk.
		expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe(lines(A_AFTER));

		// ── Revert one hunk: the file on disk matches, the hunk is marked ──────
		await page.getByTestId("review-file").filter({ hasText: "a.txt" }).click();
		await expect(page.getByTestId("review-hunk")).toHaveCount(2);
		await page.getByTestId("review-hunk").first().getByTestId("review-revert-hunk").click();
		await expect(page.getByTestId("review-hunk").first()).toHaveAttribute("data-reverted", "true");
		await expect(page.getByTestId("review-open-state")).toHaveText("Partly reverted");
		expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe(
			lines(A_BEFORE.map((l) => (l === "line 11" ? "LINE 11 (edited)" : l)))
		);

		// ── Ask about this: a quoted block in the composer, not sent ───────────
		await page.evaluate(() => {
			const rows = [
				...document.querySelectorAll<HTMLElement>(
					'[data-testid="review-hunk"][data-index="1"] .dl'
				),
			];
			const range = document.createRange();
			range.setStartBefore(rows.find((r) => r.dataset.kind === "add") as HTMLElement);
			range.setEndAfter(rows.find((r) => r.dataset.kind === "add") as HTMLElement);
			const sel = document.getSelection();
			sel?.removeAllRanges();
			sel?.addRange(range);
		});
		await page.getByTestId("review-ask").click();
		await expect(box).toHaveValue(/`a\.txt:11`[\s\S]*LINE 11 \(edited\)/);
		await expect(page.getByText("edit the files")).toHaveCount(1); // only the earlier prompt: nothing was sent

		// ── A concurrent change: Revert refuses and writes nothing ─────────────
		await page.getByTestId("review-back").click();
		await page.getByTestId("review-file").filter({ hasText: "b.txt" }).click();
		writeFileSync(join(ws, "b.txt"), "bee\nbuzz\nsomeone else was here\n");
		await page.getByTestId("review-revert-file").click();
		await expect(page.getByTestId("review-conflict")).toContainText("changed on the computer");
		expect(readFileSync(join(ws, "b.txt"), "utf8")).toBe("bee\nbuzz\nsomeone else was here\n");
		// ── A file the agent created: Revert deletes it, after a confirmation ──
		await page.getByTestId("review-back").click();
		await page.getByTestId("review-file").filter({ hasText: "c.txt" }).click();
		await page.getByTestId("review-revert-file").click();
		await expect(page.getByTestId("review-delete-confirm")).toContainText(
			"Delete c.txt from the computer? The agent created it in this turn."
		);
		expect(existsSync(join(ws, "c.txt"))).toBe(true); // asking deletes nothing
		await page.getByTestId("review-delete-go").click();
		await expect(page.getByTestId("review-open-state")).toHaveText("Reverted");
		expect(existsSync(join(ws, "c.txt"))).toBe(false);

		// ── Marks follow the user: a fresh load in a new page still shows them ──
		await page.reload();
		await expect(page.getByLabel("Chat messages").getByText("Edited the files.")).toBeVisible({
			timeout: 60_000,
		});
		await page.getByLabel("Chat messages").getByText("Edited the files.").hover();
		await page.getByTestId("review-changes").click();
		await expect(page.getByTestId("review-file").filter({ hasText: "c.txt" })).toContainText(
			"Reverted"
		);
		await expect(page.getByTestId("review-file").filter({ hasText: "a.txt" })).toContainText(
			"Partly reverted"
		);
	});
});
