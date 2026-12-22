/* eslint-disable @typescript-eslint/no-non-null-assertion -- boxes the test has just waited for */
/**
 * The side pane on a phone is a page of its own: the whole screen, a Back that
 * steps back inside it or closes it, an X that always closes, and history
 * entries that make the phone's own Back (the browser's here) do the same. At
 * Playwright's own device presets, so the viewport, the pixel ratio and touch
 * are the phone's. The /code half is tests/code-side-pane-phone.spec.ts.
 */
import { devices } from "playwright/test";
import type { Page } from "playwright/test";
import type { Db } from "mongodb";
import { test, expect, E2E_APP_BASE, type MockOpenAIControl } from "./fixtures.ts";

const TOOL_MODEL = "test-org/artifact-tool";
const PANE_LABEL = "File panel";

async function useModel(db: Db, session: { sessionId: string }, model: string) {
	await db
		.collection("settings")
		.updateOne({ sessionId: session.sessionId }, { $set: { activeModel: model } });
}

async function send(page: Page, text: string) {
	await page.getByPlaceholder("Ask anything").fill(text);
	await page.getByRole("button", { name: "Send message" }).click();
}

/** How many history entries the pane holds right now (the page state of this entry). */
const paneEntries = (page: Page) =>
	page.evaluate(() => {
		// SvelteKit 3 keeps the entry's page state, devalue-serialised, in its metadata.
		const raw = history.state?.["sveltekit:metadata"]?.state as string | undefined;
		if (!raw) return 0;
		const table = JSON.parse(raw) as unknown[];
		const step = (table[0] as { paneStep?: number } | null)?.paneStep;
		return typeof step === "number" ? (table[step] as number) : 0;
	});

// A preset's browser is part of the preset; the project's own (Chromium) runs it.
const presets = [
	["Pixel 7", devices["Pixel 7"]],
	["iPhone 14", devices["iPhone 14"]],
] as const;

for (const [name, preset] of presets) {
	test.describe(`the side pane on a phone (${name})`, () => {
		const { defaultBrowserType: _browser, ...use } = preset;
		void _browser;
		test.use(use);

		/** A conversation with two versions of one artifact, left on the chat. */
		async function twoVersions(
			page: Page,
			mockOpenAI: MockOpenAIControl,
			db: Db,
			session: { sessionId: string }
		) {
			await useModel(db, session, TOOL_MODEL);
			await mockOpenAI.setDefaultScenario({
				toolCalls: [
					{
						id: "call_v1",
						name: "artifact",
						arguments: JSON.stringify({
							command: "create",
							identifier: "landing",
							type: "html",
							title: "Landing page",
							content: "<h1>Landing</h1><p>Version one.</p>",
						}),
					},
				],
				content: ["First", " done", "."],
				chunkDelayMs: 10,
			});
			await page.goto(`${E2E_APP_BASE}/`);
			await send(page, "build a landing page");
			await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
			await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
				"First done.",
				{ timeout: 30_000 }
			);
			await mockOpenAI.setDefaultScenario({
				toolCalls: [
					{
						id: "call_v2",
						name: "artifact",
						arguments: JSON.stringify({
							command: "update",
							identifier: "landing",
							old_str: "Version one.",
							new_str: "Version two.",
						}),
					},
				],
				content: ["Second", " done", "."],
				chunkDelayMs: 10,
			});
			await send(page, "make it version two");
			await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
				"Second done.",
				{ timeout: 30_000 }
			);
			await expect(page.locator('[aria-label="Open file: Landing page"]')).toHaveCount(2);
		}

		test("opens full screen; the browser's Back closes it and the chat is still there", async ({
			page,
			mockOpenAI,
			db,
			session,
		}) => {
			await twoVersions(page, mockOpenAI, db, session);
			const chatUrl = page.url();
			const card = page.locator('[aria-label="Open file: Landing page"]').last();
			await card.click();
			const pane = page.getByRole("dialog", { name: PANE_LABEL });
			await expect(pane).toBeVisible({ timeout: 30_000 });
			await expect(pane).toContainText("Landing page");

			// The whole viewport, no strip of the page beside it.
			await expect
				.poll(async () => {
					const box = await pane.boundingBox();
					const vp = page.viewportSize()!;
					return box && { x: box.x, y: box.y, w: box.width, h: box.height, vp };
				})
				.toMatchObject({ x: 0, y: 0 });
			const box = (await pane.boundingBox())!;
			const vp = page.viewportSize()!;
			expect(box.width).toBe(vp.width);
			expect(box.height).toBe(vp.height);
			// Back on the left, the title between, Close on the right.
			const back = await page.getByTestId("side-pane-back").boundingBox();
			const close = await page.getByTestId("side-pane-close").boundingBox();
			expect(back!.x).toBeLessThan(close!.x);
			// The page behind does not scroll.
			expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).toBe(
				"hidden"
			);
			expect(await paneEntries(page)).toBe(1);

			await page.goBack();
			await expect(pane).toHaveCount(0);
			await expect(page).toHaveURL(chatUrl);
			await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
				"Second done."
			);
			// Closed means focus is back on the card that opened it.
			await expect(card).toBeFocused();
			expect(await paneEntries(page)).toBe(0);
		});

		test("Back steps from an older version to the current one, then closes", async ({
			page,
			mockOpenAI,
			db,
			session,
		}) => {
			await twoVersions(page, mockOpenAI, db, session);
			await page.locator('[aria-label="Open file: Landing page"]').last().click();
			const pane = page.getByRole("dialog", { name: PANE_LABEL });
			await expect(pane).toBeVisible({ timeout: 30_000 });
			// The pane opens before it knows its versions: step only once it shows "v2 / 2" and the
			// arrow is live, so the click cannot land on a pane that is still settling.
			// It also slides in: a press that starts on a moving button can end beside it.
			await expect.poll(async () => (await pane.boundingBox())?.x).toBe(0);
			await expect(pane.getByText("v2 / 2")).toBeVisible();
			await expect(pane.getByTitle("Previous version")).toBeEnabled();
			await pane.getByTitle("Previous version").click();
			await expect.poll(() => paneEntries(page)).toBe(2);
			await expect(pane.getByText("v1 / 2")).toBeVisible();

			// The phone's Back goes one step: the pane is still there, on the current version.
			await page.goBack();
			await expect(pane.getByText("v2 / 2")).toBeVisible();
			await expect(pane).toBeVisible();
			expect(await paneEntries(page)).toBe(1);

			// The header arrow does the same thing: another step, then it closes.
			await pane.getByTitle("Previous version").click();
			await expect.poll(() => paneEntries(page)).toBe(2);
			await page.getByTestId("side-pane-back").click();
			await expect(pane.getByText("v2 / 2")).toBeVisible();
			await expect.poll(() => paneEntries(page)).toBe(1);
			await page.getByTestId("side-pane-back").click();
			await expect(pane).toHaveCount(0);
			await expect.poll(() => paneEntries(page)).toBe(0);
		});

		test("X closes from a nested step and leaves no entry behind", async ({
			page,
			mockOpenAI,
			db,
			session,
		}) => {
			await twoVersions(page, mockOpenAI, db, session);
			const chatUrl = page.url();
			await page.locator('[aria-label="Open file: Landing page"]').last().click();
			const pane = page.getByRole("dialog", { name: PANE_LABEL });
			await expect(pane).toBeVisible({ timeout: 30_000 });
			// The pane opens before it knows its versions: step only once it shows "v2 / 2" and the
			// arrow is live, so the click cannot land on a pane that is still settling.
			// It also slides in: a press that starts on a moving button can end beside it.
			await expect.poll(async () => (await pane.boundingBox())?.x).toBe(0);
			await expect(pane.getByText("v2 / 2")).toBeVisible();
			await expect(pane.getByTitle("Previous version")).toBeEnabled();
			await pane.getByTitle("Previous version").click();
			await expect.poll(() => paneEntries(page)).toBe(2);

			await page.getByTestId("side-pane-close").click();
			await expect(pane).toHaveCount(0);
			await expect.poll(() => paneEntries(page)).toBe(0);
			await expect(page).toHaveURL(chatUrl);

			// One more Back leaves the chat for where it came from, not into a stale pane.
			await page.goBack();
			await expect(page).toHaveURL(`${E2E_APP_BASE}/`);
			await expect(page.getByRole("dialog", { name: PANE_LABEL })).toHaveCount(0);
		});

		test("Escape closes it, and a reload with it open leaves nothing dangling", async ({
			page,
			mockOpenAI,
			db,
			session,
		}) => {
			await twoVersions(page, mockOpenAI, db, session);
			const chatUrl = page.url();
			const card = page.locator('[aria-label="Open file: Landing page"]').last();
			await card.click();
			const pane = page.getByRole("dialog", { name: PANE_LABEL });
			await expect(pane).toBeVisible({ timeout: 30_000 });
			await page.keyboard.press("Escape");
			await expect(pane).toHaveCount(0);
			await expect.poll(() => paneEntries(page)).toBe(0);

			await card.click();
			await expect(pane).toBeVisible();
			await expect.poll(() => paneEntries(page)).toBe(1);
			await page.reload();
			await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
				"Second done."
			);
			// The pane is gone with the reload, and so is its entry.
			await expect(pane).toHaveCount(0);
			await expect.poll(() => paneEntries(page)).toBe(0);
			await page.goBack();
			await expect(page).toHaveURL(`${E2E_APP_BASE}/`);
			expect(chatUrl).toMatch(/\/conversation\//);
		});
	});
}
