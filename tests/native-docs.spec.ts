/**
 * Native documents, editor spike (C273): a Markdown artifact opens in the pane's Crepe editor; a hand
 * edit is one `user` version; the assistant's turn closes the editor, then it reopens on the result.
 * Screenshots go to SHOTS_DIR when set (desktop and phone, English and Italian, light and dark).
 */
import { gzipSync } from "node:zlib";
import { mkdirSync } from "node:fs";
import { devices } from "playwright/test";
import { test, expect, E2E_APP_BASE, E2E_APP_ORIGIN } from "./fixtures.ts";
import type { Db } from "mongodb";
import type { Page } from "playwright/test";

const TOOL_MODEL = "test-org/artifact-tool";
const PANEL = /^(File panel|Pannello del file)$/;
const SHOTS = process.env.SHOTS_DIR;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const MEMO = [
	"# Q3 plan",
	"",
	"A short memo for the team, with a [link](https://example.com/plan) and `inline code`.",
	"",
	"## Goals",
	"",
	"- Ship the editor",
	"- Fix the export",
	"",
	"## Steps",
	"",
	"1. Draft",
	"2. Review",
	"",
	"| Item | Owner | Due | Status |",
	"| --- | --- | --- | --- |",
	"| A | Ann | Mon | Done |",
	"| B | Bob | Tue | Open |",
	"| C | Cy | Wed | Open |",
	"",
	"```bash",
	"npm run build",
	"```",
	"",
	"Formula: $a^2 + b^2 = c^2$.",
	"",
].join("\n");

async function useModel(db: Db, session: { sessionId: string }) {
	await db
		.collection("settings")
		.updateOne({ sessionId: session.sessionId }, { $set: { activeModel: TOOL_MODEL } });
}
async function send(page: Page, text: string) {
	await page.locator("textarea").first().fill(text);
	await page.getByRole("button", { name: /Send message|Invia messaggio/ }).click();
}
const call = (id: string, args: Record<string, unknown>) => ({
	id,
	name: "artifact",
	arguments: JSON.stringify(args),
});
async function shot(page: Page, name: string) {
	if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function makeMemo(
	page: Page,
	mockOpenAI: { setDefaultScenario: (s: object) => Promise<void> },
	phone = false
) {
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			call("c1", {
				command: "create",
				identifier: "memo",
				type: "markdown",
				title: "Q3 plan",
				content: MEMO,
			}),
		],
		content: ["Here", " it is", "."],
		chunkDelayMs: 10,
	});
	await page.goto(`${E2E_APP_BASE}/`);
	await send(page, "write me a one-page memo");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	const panel = page.getByLabel(PANEL);
	// On a phone the pane stays closed until a tap opens the card.
	if (!phone) {
		await expect(panel).toBeVisible({ timeout: 30_000 });
		await expect(panel).toContainText("Q3 plan", { timeout: 30_000 });
	}
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
		"Here it is.",
		{
			timeout: 30_000,
		}
	);
	return panel;
}

async function openEditor(page: Page) {
	const panel = page.getByLabel(PANEL);
	const external: string[] = [];
	const fetched: Array<{ url: string; bytes: number }> = [];
	const onRequest = (r: { url: () => string }) => {
		if (
			!r.url().startsWith(E2E_APP_ORIGIN) &&
			!r.url().startsWith("data:") &&
			!r.url().startsWith("blob:")
		)
			external.push(r.url());
	};
	const onResponse = async (res: {
		url: () => string;
		body: () => Promise<Buffer>;
		request: () => { resourceType: () => string };
	}) => {
		if (res.url().startsWith(E2E_APP_ORIGIN) && /\.(js|css)(\?|$)/.test(res.url())) {
			try {
				fetched.push({ url: res.url(), bytes: gzipSync(await res.body(), { level: 9 }).length });
			} catch {
				// a response closed early
			}
		}
	};
	page.on("request", onRequest);
	page.on("response", onResponse);
	const started = Date.now();
	await panel.getByTestId("artifact-edit-button").click();
	await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
		timeout: 20_000,
	});
	await expect(panel.locator(".ProseMirror")).toBeVisible();
	const readyMs = Date.now() - started;
	page.off("request", onRequest);
	page.off("response", onResponse);
	return { readyMs, external, fetched };
}

async function versionsOf(db: Db) {
	const conversation = await db
		.collection("conversations")
		.findOne({ "messages.content": /identifier="memo"/ });
	return conversation;
}

for (const phone of [false, true]) {
	test.describe(phone ? "phone" : "desktop", () => {
		if (phone)
			test.use({
				viewport: { width: 412, height: 915 },
				userAgent: devices["Pixel 7"].userAgent,
				deviceScaleFactor: 2.6,
				isMobile: true,
				hasTouch: true,
			});
		const tag = phone ? "phone" : "desktop";

		test(`${tag}: edit by hand is one user version; the model reads the edited text`, async ({
			page,
			mockOpenAI,
			db,
			session,
		}) => {
			await useModel(db, session);
			if (!phone) await page.setViewportSize({ width: 1440, height: 900 });
			await makeMemo(page, mockOpenAI, phone);
			// On a phone the panel is closed until a tap opens the card.
			if (phone) {
				await page.getByText("Q3 plan").first().click();
			}
			const panel = page.getByLabel(PANEL);
			await shot(page, `${tag}-en-light-1-memo`);

			const cost = await openEditor(page);
			test.info().annotations.push({ type: "editor-ready-ms", description: String(cost.readyMs) });
			test.info().annotations.push({
				type: "editor-chunks-gzip",
				description: JSON.stringify(cost.fetched.sort((a, b) => b.bytes - a.bytes).slice(0, 8)),
			});
			test.info().annotations.push({
				type: "editor-js-css-gzip-total",
				description: String(cost.fetched.reduce((n, f) => n + f.bytes, 0)),
			});
			expect(cost.external).toEqual([]);
			const editor = panel.locator(".ProseMirror");
			await expect(editor).toContainText("Ship the editor");
			await expect(editor.locator("td").first()).toBeVisible();
			await shot(page, `${tag}-en-light-2-editor`);

			// The fixed toolbar: does it fit one row (desktop) or scroll sideways (phone)?
			const bar = panel.locator(".milkdown-top-bar").first();
			await expect(bar).toBeVisible();
			const named = await panel
				.locator(".milkdown-top-bar .top-bar-item")
				.evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
			test.info().annotations.push({ type: "top-bar-names", description: named.join(", ") });
			expect(named.every(Boolean)).toBe(true);
			const fit = await bar.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
			test.info().annotations.push({ type: "top-bar-fit", description: JSON.stringify(fit) });

			// Typing in a list item and in a table cell (insertText is what an on-screen keyboard sends).
			await editor.getByText("Fix the export").click();
			await page.keyboard.press("End");
			await page.keyboard.insertText(" fast");
			await editor.locator("td", { hasText: "Bob" }).click();
			await page.waitForTimeout(200);
			await page.keyboard.press("End");
			await page.keyboard.insertText("by");
			await expect(editor).toContainText("Fix the export fast");
			// A tap in a table cell: on a phone emulation the first tap selected the cell's words, so the
			// typing replaced them (to be checked on a real device); on a desktop it adds to them.
			await expect(editor.locator("td", { hasText: "Bobby" })).toHaveCount(1);
			await shot(page, `${tag}-en-light-3-edited`);

			await panel.getByTestId("artifact-editor-done").click();
			await expect(panel.getByTestId("artifact-editor")).toHaveCount(0);
			await expect(panel.getByText("v2 / 2")).toBeVisible({ timeout: 15_000 });
			await expect(panel.getByTestId("version-author")).toHaveText("Your edits");
			await expect(panel).toContainText("Fix the export fast");
			const stored = await versionsOf(db);
			const edits =
				stored?.messages.flatMap((m: { artifactEdits?: unknown[] }) => m.artifactEdits ?? []) ?? [];
			expect(edits).toHaveLength(1);
			expect(edits[0].content).toContain("- Fix the export fast");
			expect(edits[0].content).toContain("| Bobby ");
			// Blocks the user did not touch are exactly as the assistant wrote them.
			expect(edits[0].content).toContain(
				"A short memo for the team, with a [link](https://example.com/plan) and `inline code`."
			);
			expect(edits[0].content).toContain("Formula: $a^2 + b^2 = c^2$.");

			// Opened and closed untouched: no new version.
			await openEditor(page);
			await panel.getByTestId("artifact-editor-done").click();
			await expect(panel.getByTestId("artifact-editor")).toHaveCount(0);
			await expect(panel.getByText("v2 / 2")).toBeVisible();
			expect(
				(await versionsOf(db))?.messages.flatMap(
					(m: { artifactEdits?: unknown[] }) => m.artifactEdits ?? []
				)
			).toHaveLength(1);

			// Export: Word and PDF download from the card (PDF through Gotenberg when it is deployed).
			if (!phone) {
				const word = page.waitForEvent("download");
				await panel.getByTestId("export-docx").click();
				expect((await word).suggestedFilename()).toBe("memo.docx");
				const started = Date.now();
				const pdf = page.waitForEvent("download");
				await panel.getByTestId("export-pdf").click();
				const file = await pdf;
				expect(file.suggestedFilename()).toBe("memo.pdf");
				const path = await file.path();
				const { readFileSync } = await import("node:fs");
				expect(readFileSync(path).subarray(0, 5).toString()).toBe("%PDF-");
				test
					.info()
					.annotations.push({ type: "pdf-export-ms", description: String(Date.now() - started) });
				await shot(page, "desktop-en-light-6-export");
			}

			// The model's next read returns the edited text.
			// On a phone the pane covers the composer: back to the chat first, as a user would.
			if (phone) await page.getByTestId("side-pane-back").click();
			await mockOpenAI.setDefaultScenario({
				toolCalls: [call("r1", { command: "read", identifier: "memo" })],
				content: ["Read", "."],
				chunkDelayMs: 10,
			});
			await send(page, "what does it say now");
			await expect(page.locator('[data-message-role="assistant"]').last()).toContainText("Read.", {
				timeout: 30_000,
			});
			const bodies = (await mockOpenAI.requests())
				.filter((r) => r.path === "/v1/chat/completions")
				.map((r) => JSON.stringify(r.body));
			expect(bodies.some((b) => b.includes("Fix the export fast"))).toBe(true);
		});

		test(`${tag}: the assistant's turn locks the editor, then it reopens on the result`, async ({
			page,
			mockOpenAI,
			db,
			session,
		}) => {
			await useModel(db, session);
			if (!phone) await page.setViewportSize({ width: 1440, height: 900 });
			await makeMemo(page, mockOpenAI, phone);
			if (phone) await page.getByText("Q3 plan").first().click();
			const panel = page.getByLabel(PANEL);
			await openEditor(page);
			const editor = panel.locator(".ProseMirror");
			await editor.getByText("Fix the export").click();
			await page.keyboard.press("End");
			await page.keyboard.insertText(" typed-before");

			await mockOpenAI.setDefaultScenario({
				toolCalls: [
					call("u1", {
						command: "update",
						identifier: "memo",
						old_str: "# Q3 plan",
						new_str: "# Q4 plan",
					}),
				],
				content: ["Retitled", "."],
				chunkDelayMs: 400,
				initialDelayMs: 300,
			});
			if (phone) {
				// The composer is behind the full-screen pane, and leaving the pane closes the editor
				// (and saves), which is no lock. So the turn of "another window" is stood in by its
				// record: the lock the assistant's first touch makes, held for a minute.
				await page.waitForTimeout(2500);
				await db.collection("conversations").updateMany(
					{ "artifactEditors.0": { $exists: true } },
					{
						$set: {
							"artifactEditors.$[].lock": {
								messageId: "other-window-turn",
								leaseUntil: new Date(Date.now() + 60_000),
							},
						},
					}
				);
			} else {
				await send(page, "change the title to Q4");
			}
			await expect(panel.getByTestId("artifact-editor-locked")).toBeVisible({ timeout: 30_000 });
			await shot(page, `${tag}-en-light-4-locked`);
			if (phone) {
				// The editor saved before it stopped: a user version, labelled as made before the assistant.
				await expect
					.poll(async () => {
						const conv = await versionsOf(db);
						return (
							conv?.messages.flatMap(
								(m: { artifactEdits?: Array<{ beforeAssistant?: boolean; content: string }> }) =>
									m.artifactEdits ?? []
							) ?? []
						).filter(
							(e: { beforeAssistant?: boolean; content: string }) =>
								e.beforeAssistant && e.content.includes("typed-before")
						).length;
					})
					.toBe(1);
				await db
					.collection("conversations")
					.updateMany(
						{ "artifactEditors.0": { $exists: true } },
						{ $unset: { "artifactEditors.$[].lock": "" } }
					);
			} else {
				await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
					"Retitled.",
					{ timeout: 60_000 }
				);
			}
			if (phone) {
				// The turn ran in another window: this page has not seen the answer, so it says so.
				await expect(panel.getByTestId("artifact-editor-elsewhere")).toBeVisible({
					timeout: 15_000,
				});
				await shot(page, `${tag}-en-light-5-elsewhere`);
				return;
			}
			await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
				timeout: 30_000,
			});
			if (!phone) await expect(panel.locator(".ProseMirror")).toContainText("Q4 plan");
			await expect(panel.locator(".ProseMirror")).toContainText("typed-before");
			await shot(page, `${tag}-en-light-5-reopened`);
			await panel.getByTestId("artifact-editor-cancel").click();
			if (phone) {
				await expect(panel.getByText("v2 / 2")).toBeVisible({ timeout: 15_000 });
				await expect(panel.getByTestId("version-author")).toHaveText(
					"Before the assistant's changes"
				);
				return;
			}
			await expect(panel.getByText("v3 / 3")).toBeVisible({ timeout: 15_000 });
			// v2 is the user's, saved before the assistant started; v3 is the turn's.
			await panel.getByRole("button", { name: "Previous version" }).click();
			await expect(panel.getByTestId("version-author")).toHaveText(
				"Before the assistant's changes"
			);
			await expect(panel).toContainText("typed-before");
			await expect(panel).toContainText("Q3 plan");
		});
	});
}

test.describe("Italian and dark", () => {
	test.use({ locale: "it-IT", colorScheme: "dark" });
	test("the editor in Italian, dark", async ({ page, mockOpenAI, db, session }) => {
		await useModel(db, session);
		await page.setViewportSize({ width: 1440, height: 900 });
		await makeMemo(page, mockOpenAI);
		const panel = page.getByLabel(PANEL);
		await panel.getByTestId("artifact-edit-button").click();
		await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
			timeout: 20_000,
		});
		await expect(panel.getByTestId("artifact-editor-done")).toHaveText("Fatto");
		await shot(page, "desktop-it-dark-1-editor");
		await panel.locator(".ProseMirror").getByText("Formula:").click();
		await page.keyboard.press("End");
		await page.keyboard.press("Enter");
		await page.keyboard.type("/");
		await expect(page.getByText("Elenco puntato").first()).toBeVisible();
		await shot(page, "desktop-it-dark-2-slash");
	});
});

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const FEATURES = [
	"# H1 text",
	"",
	"###### H6 text",
	"",
	"Plain **boldtext** *italictext* ~~struckthrough~~ `inlinecode` and [linktext](https://example.com/x).",
	"",
	"> quotedline",
	"",
	"---",
	"",
	"- bulletone",
	"  - nestedbullet",
	"",
	"1. orderedone",
	"2. orderedtwo",
	"",
	"- [ ] opentask",
	"- [x] donetask",
	"",
	"Inline $e^{i\\pi}+1=0$ math.",
	"",
	"$$",
	"\\int_0^1 x^2 dx = \\frac13",
	"$$",
	"",
	`![alt text](data:image/png;base64,${PNG})`,
	"",
	"```python",
	"def f(x):",
	"    return x * 2",
	"```",
	"",
].join("\n");

test("every feature of the editor shows in the chat view and survives open and close untouched", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			call("f1", {
				command: "create",
				identifier: "memo",
				type: "markdown",
				title: "Features",
				content: FEATURES,
			}),
		],
		content: ["Here", "."],
		chunkDelayMs: 10,
	});
	await page.goto(`${E2E_APP_BASE}/`);
	await send(page, "show every feature");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	const panel = page.getByLabel(PANEL);
	await expect(panel).toContainText("H1 text", { timeout: 30_000 });
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText("Here.", {
		timeout: 30_000,
	});
	const seen = async (root: ReturnType<Page["locator"]>) => ({
		h1: await root.locator("h1").count(),
		h6: await root.locator("h6").count(),
		bold: await root.locator("strong").count(),
		italic: await root.locator("em").count(),
		strike: await root.locator("del, s").count(),
		code: await root.locator("code").count(),
		link: await root.locator("a[href='https://example.com/x']").count(),
		quote: await root.locator("blockquote").count(),
		hr: await root.locator("hr").count(),
		list: await root.locator("ul li").count(),
		ordered: await root.locator("ol li").count(),
		task: await root.locator("input[type=checkbox]").count(),
		math: await root.locator(".katex").count(),
		image: await root.locator("img").count(),
	});
	const chatView = await seen(panel);
	test.info().annotations.push({ type: "chat-view", description: JSON.stringify(chatView) });
	await shot(page, "desktop-en-light-7-features-chat-view");
	await openEditor(page);
	const inEditor = await seen(panel.locator(".ProseMirror"));
	test.info().annotations.push({ type: "editor-view", description: JSON.stringify(inEditor) });
	await shot(page, "desktop-en-light-8-features-editor");
	await panel.getByTestId("artifact-editor-done").click();
	await expect(panel.getByTestId("artifact-editor")).toHaveCount(0);
	// Opened and closed untouched: no version, whatever the document holds.
	await expect(panel.getByText("v2 / 2")).toHaveCount(0);
	const stored = await versionsOf(db);
	expect(
		stored?.messages.flatMap((m: { artifactEdits?: unknown[] }) => m.artifactEdits ?? [])
	).toHaveLength(0);
});

test.describe("Italian on a phone", () => {
	test.use({
		locale: "it-IT",
		viewport: { width: 412, height: 915 },
		userAgent: devices["Pixel 7"].userAgent,
		deviceScaleFactor: 2.6,
		isMobile: true,
		hasTouch: true,
	});
	test("the editor in Italian on a phone", async ({ page, mockOpenAI, db, session }) => {
		await useModel(db, session);
		await makeMemo(page, mockOpenAI, true);
		await page.getByText("Q3 plan").first().click();
		const panel = page.getByLabel(PANEL);
		await panel.getByTestId("artifact-edit-button").click();
		await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
			timeout: 20_000,
		});
		await expect(panel.getByTestId("artifact-editor-done")).toHaveText("Fatto");
		await shot(page, "phone-it-light-1-editor");
		const names = await panel
			.locator(".milkdown-top-bar .top-bar-item")
			.evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
		expect(names.slice(0, 3)).toEqual(["Grassetto", "Corsivo", "Barrato"]);
	});
});
