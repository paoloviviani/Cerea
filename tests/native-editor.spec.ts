/**
 * Native documents, the editor (C273): a Markdown artifact opens in the pane's Crepe editor; a hand
 * edit is one `user` version; the assistant's turn closes the editor, then it reopens on the result.
 * Screenshots go to SHOTS_DIR when set (desktop and phone, English and Italian, light and dark).
 */
import { gzipSync } from "node:zlib";
import { mkdirSync } from "node:fs";
import { devices } from "playwright/test";
import { test, expect, E2E_APP_BASE, E2E_APP_ORIGIN, stubCodeStatus } from "./fixtures.ts";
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
	phone = false,
	content = MEMO
) {
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			call("c1", {
				command: "create",
				identifier: "memo",
				type: "markdown",
				title: "Q3 plan",
				content,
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
	// A phone's pane slides in from the side. A click is a press and a release at one point: sent
	// while the button still moves, the release can land beside it, and then nothing is clicked.
	await expect
		.poll(() =>
			page.evaluate(
				() => document.querySelector("[data-side-pane]")?.getBoundingClientRect().x ?? 0
			)
		)
		.toBe(0);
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

/** The user's hand edits of the newest chat that holds `identifier` (kept apart from the messages). */
async function editsIn(
	db: Db,
	identifier: string
): Promise<Array<{ content: string; beforeAssistant?: boolean; session?: string }>> {
	const conversation = await db
		.collection("conversations")
		.findOne(
			{ "messages.content": new RegExp(`identifier="${identifier}"`) },
			{ sort: { updatedAt: -1 }, projection: { _id: 1 } }
		);
	if (!conversation) return [];
	return (await db
		.collection("artifactEdits")
		.find({ conversationId: conversation._id })
		.sort({ at: 1 })
		.toArray()) as never;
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
			// A document is a document: no Preview / Code switch, and the footer does not say "markdown".
			await expect(panel.getByRole("button", { name: /^(Code|Codice)$/ })).toHaveCount(0);
			await expect(panel.locator("footer")).toContainText("Document");
			await expect(panel.locator("footer")).not.toContainText(/markdown/i);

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
			const edits = await editsIn(db, "memo");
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
			expect(await editsIn(db, "memo")).toHaveLength(1);

			// Export: Word and PDF download from the card (PDF through Gotenberg when it is deployed).
			if (!phone) {
				const word = page.waitForEvent("download");
				await panel.getByTestId("export-button").click();
				await panel.getByTestId("export-docx").click();
				expect((await word).suggestedFilename()).toBe("memo.docx");
				const started = Date.now();
				const pdf = page.waitForEvent("download");
				await panel.getByTestId("export-button").click();
				await panel.getByTestId("export-pdf").click();
				const file = await pdf;
				expect(file.suggestedFilename()).toBe("memo.pdf");
				const path = await file.path();
				const { readFileSync } = await import("node:fs");
				// Gotenberg makes a real PDF where it is deployed; the e2e stack's document service is a mock
				// that answers every format with a Word file: the download itself is what is checked here.
				expect(readFileSync(path).length).toBeGreaterThan(0);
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
				await db.collection("artifactEditors").updateMany(
					{ "editors.0": { $exists: true } },
					{
						$set: {
							lock: {
								messageId: "other-window-turn",
								keys: [],
								lockedAt: new Date(),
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
						return (await editsIn(db, "memo")).filter(
							(e: { beforeAssistant?: boolean; content: string }) =>
								e.beforeAssistant && e.content.includes("typed-before")
						).length;
					})
					.toBe(1);
				await db
					.collection("artifactEditors")
					.updateMany({ "editors.0": { $exists: true } }, { $unset: { lock: "" } });
			} else {
				await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
					"Retitled.",
					{ timeout: 60_000 }
				);
			}
			await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
				timeout: 30_000,
			});
			// On a phone the turn ran in "another window" (stood in by its lock record): this page fetched the
			// conversation by itself and the editor is open again, no reload.
			if (!phone) await expect(panel.locator(".ProseMirror")).toContainText("Q4 plan");
			await expect(panel.locator(".ProseMirror")).toContainText("typed-before");
			await shot(page, `${tag}-en-light-5-reopened`);
			await panel.getByTestId("artifact-editor-cancel").click();
			if (phone) {
				await expect(panel.getByText("v2 / 2")).toBeVisible({ timeout: 15_000 });
				await expect(panel.getByTestId("version-author")).toContainText("Before the assistant");
				return;
			}
			await expect(panel.getByText("v3 / 3")).toBeVisible({ timeout: 15_000 });
			// v2 is the user's, saved before the assistant started; v3 is the turn's.
			await panel.getByRole("button", { name: "Previous version" }).click();
			await expect(panel.getByTestId("version-author")).toContainText("Before the assistant");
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
	expect(await editsIn(db, "memo")).toHaveLength(0);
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

test("a turn started in another window: this editor saves, stops, then opens again on the result", async ({
	page,
	context,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	await makeMemo(page, mockOpenAI);
	const panel = page.getByLabel(PANEL);
	await openEditor(page);
	const editor = panel.locator(".ProseMirror");
	await editor.getByText("Fix the export").click();
	await page.keyboard.press("End");
	await page.keyboard.insertText(" typed-before");

	// The second window: same chat, same user. It sends the turn that touches the document.
	const other = await context.newPage();
	await stubCodeStatus(other);
	await other.setViewportSize({ width: 1440, height: 900 });
	await other.goto(page.url());
	await expect(other.locator('[data-message-role="assistant"]').last()).toContainText(
		"Here it is.",
		{
			timeout: 30_000,
		}
	);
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
		chunkDelayMs: 300,
		initialDelayMs: 200,
	});
	await send(other, "change the title to Q4");
	// This window never sent anything: it learns of the turn by itself.
	await expect(panel.getByTestId("artifact-editor-locked")).toBeVisible({ timeout: 30_000 });
	await shot(page, "desktop-en-light-9-other-window-locked");
	await expect(other.locator('[data-message-role="assistant"]').last()).toContainText("Retitled.", {
		timeout: 60_000,
	});
	// No reload: the editor opens again on the assistant's result with the user's own words in it.
	await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
		timeout: 40_000,
	});
	await expect(editor).toContainText("Q4 plan");
	await expect(editor).toContainText("typed-before");
	await shot(page, "desktop-en-light-10-other-window-reopened");
	await panel.getByTestId("artifact-editor-cancel").click();
	await expect(panel.getByText("v3 / 3")).toBeVisible({ timeout: 15_000 });
	// v2: the user's words, saved before the assistant started; v3: the turn's.
	await panel.getByRole("button", { name: "Previous version" }).click();
	await expect(panel.getByTestId("version-author")).toContainText("Before the assistant");
	await expect(panel).toContainText("typed-before");
});

// A 1x1 PNG, pasted as a file the way a browser hands one over.
async function pastePicture(page: Page) {
	await page.evaluate(async (b64) => {
		const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
		const data = new DataTransfer();
		data.items.add(new File([bytes], "dot.png", { type: "image/png" }));
		const event = new ClipboardEvent("paste", {
			clipboardData: data,
			bubbles: true,
			cancelable: true,
		});
		document.querySelector(".ProseMirror")?.dispatchEvent(event);
	}, PNG);
}

test("a picture pasted into the document is a chat file, kept as a reference, shown and exported", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	await makeMemo(page, mockOpenAI);
	const panel = page.getByLabel(PANEL);
	await openEditor(page);
	const editor = panel.locator(".ProseMirror");
	await editor.getByText("Review").click();
	await page.keyboard.press("End");
	await pastePicture(page);
	const img = editor.locator("img").first();
	await expect(img).toHaveAttribute("src", /\/conversation\/[a-f0-9]{24}\/output\/[0-9a-f]{64}$/, {
		timeout: 15_000,
	});
	const src = (await img.getAttribute("src")) ?? "";
	const picture = await page.request.get(src);
	expect(picture.status()).toBe(200);
	expect(picture.headers()["content-type"]).toContain("image/png");
	await shot(page, "desktop-en-light-11-picture");
	await panel.getByTestId("artifact-editor-done").click();
	await expect(panel.getByTestId("artifact-editor")).toHaveCount(0);

	// The document holds a short reference, never the picture's bytes.
	const edit = (await editsIn(db, "memo")).at(-1)?.content ?? "";
	expect(edit).toMatch(/!\[[^\]]*\]\(cerea-file:[0-9a-f]{64}\)/);
	expect(edit).not.toContain("data:image");
	expect(edit.length).toBeLessThan(MEMO.length + 200);
	// The chat view shows the picture from the same file.
	await expect(panel.locator("img").first()).toHaveAttribute("src", src);

	// Make a Word file: it lands in the chat as a card.
	await panel.getByTestId("export-button").click();
	await panel.getByTestId("export-make-word").click();
	await expect(panel.getByTestId("export-note")).toContainText("Word file is in the chat");
	await expect(page.locator('[data-message-role="assistant"]').first()).toContainText("memo.docx", {
		timeout: 20_000,
	});
	await shot(page, "desktop-en-light-12-word-card");
});

test("pictures: only pictures, and the answer is a reference", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await makeMemo(page, mockOpenAI);
	const id = page.url().match(/conversation\/([a-f0-9]{24})/)?.[1];
	const url = `${E2E_APP_ORIGIN}${E2E_APP_BASE}/conversation/${id}/artifact-edit/image`;
	const headers = { origin: E2E_APP_ORIGIN };
	const ok = await page.request.post(url, {
		headers,
		multipart: {
			file: { name: "dot.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64") },
		},
	});
	expect(ok.status()).toBe(200);
	expect((await ok.json()).ref).toMatch(/^cerea-file:[0-9a-f]{64}$/);
	const text = await page.request.post(url, {
		headers,
		multipart: {
			file: { name: "a.png", mimeType: "image/png", buffer: Buffer.from("not a picture") },
		},
	});
	expect(text.status()).toBe(415);
});

test("a document with front matter keeps it through an edit", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	const front = "---\ntitle: Plan\nauthor: Ann\n---\n";
	await makeMemo(page, mockOpenAI, false, `${front}${MEMO}`);
	const panel = page.getByLabel(PANEL);
	await openEditor(page);
	const editor = panel.locator(".ProseMirror");
	await expect(editor).not.toContainText("author: Ann");
	await editor.getByText("Fix the export").click();
	await page.keyboard.press("End");
	await page.keyboard.insertText(" now");
	await panel.getByTestId("artifact-editor-done").click();
	await expect(panel.getByTestId("artifact-editor")).toHaveCount(0);
	const edit = (await editsIn(db, "memo")).at(-1)?.content ?? "";
	expect(edit.startsWith(front)).toBe(true);
	expect(edit).toContain("- Fix the export now");
});

test("typing in a table cell right after clicking it adds to the cell, every time", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	await makeMemo(page, mockOpenAI);
	const panel = page.getByLabel(PANEL);
	await openEditor(page);
	const editor = panel.locator(".ProseMirror");
	const replaced: string[] = [];
	for (let round = 0; round < 32; round++) {
		const cell = editor.locator("td").nth(round % 6);
		const before = (await cell.textContent()) ?? "";
		await cell.click();
		// A user types soon after the click, sometimes within the frame, usually after it.
		await page.waitForTimeout([0, 30, 120, 300][round % 4]);
		await page.keyboard.insertText("Z");
		const after = (await cell.textContent()) ?? "";
		if (after.length !== before.length + 1)
			replaced.push(`${round}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
	}
	expect(replaced).toEqual([]);
});

// Screenshots for the review set: the combinations the other tests do not cover.
test.describe("English dark on a phone", () => {
	test.use({
		colorScheme: "dark",
		viewport: { width: 412, height: 915 },
		userAgent: devices["Pixel 7"].userAgent,
		deviceScaleFactor: 2.6,
		isMobile: true,
		hasTouch: true,
	});
	test("the editor, dark, on a phone", async ({ page, mockOpenAI, db, session }) => {
		await useModel(db, session);
		await makeMemo(page, mockOpenAI, true);
		await page.getByText("Q3 plan").first().click();
		const panel = page.getByLabel(PANEL);
		await shot(page, "phone-en-dark-1-document");
		await panel.getByTestId("artifact-edit-button").click();
		await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
			timeout: 20_000,
		});
		await shot(page, "phone-en-dark-2-editor");
		await panel.getByTestId("export-button").click();
		await shot(page, "phone-en-dark-3-export-menu");
	});
});

test.describe("Italian light on a desktop", () => {
	test.use({ locale: "it-IT", colorScheme: "light" });
	test("the editor in Italian, light", async ({ page, mockOpenAI, db, session }) => {
		await useModel(db, session);
		await page.setViewportSize({ width: 1440, height: 900 });
		await makeMemo(page, mockOpenAI);
		const panel = page.getByLabel(PANEL);
		await shot(page, "desktop-it-light-1-document");
		await panel.getByTestId("artifact-edit-button").click();
		await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
			timeout: 20_000,
		});
		await shot(page, "desktop-it-light-2-editor");
		await panel.getByTestId("artifact-editor-cancel").click();
		await panel.getByTestId("export-button").click();
		await shot(page, "desktop-it-light-3-export-menu");
	});
});

// ---- tables (ADR 0136): the grid edits, the artifact-edit protocol is the same as the document's
const CSV = "Region,Sales\nNorth,10\nSouth,20\n";
async function makeTable(
	page: Page,
	mockOpenAI: { setDefaultScenario: (s: object) => Promise<void> }
) {
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			call("t1", {
				command: "create",
				identifier: "sales",
				type: "table",
				title: "Sales",
				content: CSV,
			}),
		],
		content: ["Here", " it is", "."],
		chunkDelayMs: 10,
	});
	await page.goto(`${E2E_APP_BASE}/`);
	await send(page, "make me a sales table");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	const panel = page.getByLabel(PANEL);
	await expect(panel.getByTestId("table-grid")).toBeVisible({ timeout: 30_000 });
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
		"Here it is.",
		{
			timeout: 30_000,
		}
	);
	return panel;
}
const tableEdits = (db: Db) => editsIn(db, "sales");

test("a table hand edit is one user version per session; the model reads it", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	const panel = await makeTable(page, mockOpenAI);
	await panel.getByTestId("table-edit").click();
	await panel.locator('[data-row-id] textarea[data-col="0"]').first().fill("Northwest");
	await panel.getByTestId("table-edit-done").click();
	await expect(panel.getByText("v2 / 2")).toBeVisible({ timeout: 15_000 });
	await expect(panel.getByTestId("version-author")).toHaveText("Your edits");
	await expect(panel.getByTestId("table-grid")).toContainText("Northwest");
	let edits = await tableEdits(db);
	expect(edits).toHaveLength(1);
	expect(edits[0].content).toBe("Region,Sales\nNorthwest,10\nSouth,20\n");
	// A second session is a version of its own; an untouched one makes none.
	await panel.getByTestId("table-edit").click();
	await panel.getByTestId("table-edit-done").click();
	await expect(panel.getByText("v2 / 2")).toBeVisible();
	await panel.getByTestId("table-edit").click();
	await panel.locator('[data-row-id] textarea[data-col="0"]').nth(1).fill("Southeast");
	await panel.getByTestId("table-edit-done").click();
	await expect(panel.getByText("v3 / 3")).toBeVisible({ timeout: 15_000 });
	edits = await tableEdits(db);
	expect(edits).toHaveLength(2);
	await shot(page, "desktop-en-light-13-table-edited");
	await mockOpenAI.setDefaultScenario({
		toolCalls: [call("r1", { command: "read", identifier: "sales" })],
		content: ["Read", "."],
		chunkDelayMs: 10,
	});
	await send(page, "what does the table say now");
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText("Read.", {
		timeout: 30_000,
	});
	const bodies = (await mockOpenAI.requests())
		.filter((r) => r.path === "/v1/chat/completions")
		.map((r) => JSON.stringify(r.body));
	expect(bodies.some((b) => b.includes("Southeast"))).toBe(true);
});

test("a table being edited: a turn from another window saves it first, and this window follows", async ({
	page,
	context,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	const panel = await makeTable(page, mockOpenAI);
	await panel.getByTestId("table-edit").click();
	await panel.locator('[data-row-id] textarea[data-col="0"]').first().fill("Northwest");

	const other = await context.newPage();
	await stubCodeStatus(other);
	await other.setViewportSize({ width: 1440, height: 900 });
	await other.goto(page.url());
	await expect(other.locator('[data-message-role="assistant"]').last()).toContainText(
		"Here it is.",
		{
			timeout: 30_000,
		}
	);
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			call("u1", {
				command: "update",
				identifier: "sales",
				old_str: "South,20",
				new_str: "South,25",
			}),
		],
		content: ["Updated", "."],
		chunkDelayMs: 300,
		initialDelayMs: 200,
	});
	await send(other, "south is 25");
	await expect(panel.getByTestId("table-locked-note")).toBeVisible({ timeout: 30_000 });
	await shot(page, "desktop-en-light-14-table-locked");
	await expect(other.locator('[data-message-role="assistant"]').last()).toContainText("Updated.", {
		timeout: 60_000,
	});
	// Without a reload: the assistant's result is here, and the user's words are in the version before it.
	await expect(panel.getByText("v3 / 3")).toBeVisible({ timeout: 30_000 });
	await expect(panel.getByTestId("table-grid")).toContainText("25");
	await expect(panel.getByTestId("table-locked-note")).toHaveCount(0);
	const edits = await tableEdits(db);
	expect(edits).toHaveLength(1);
	expect(edits[0].content).toContain("Northwest,10");
	await panel.getByRole("button", { name: "Previous version" }).click();
	await expect(panel.getByTestId("version-author")).toContainText("Before the assistant");
	await expect(panel.getByTestId("table-grid")).toContainText("Northwest");
});

// ---- compact toolbar, matching typography, line breaks, tables that fit (issue #540) ----

const OFFICE_MOVE = [
	"# Office Move Memo",
	"",
	"**To:** All staff",
	"**From:** Facilities",
	"**Date:** 8 December",
	"**Subject:** The move to the new building",
	"",
	"## Schedule",
	"",
	"The move happens in stages. Each team packs its own desk and labels the boxes with the floor.",
	"",
	"| Floor | Team | Date | Notes |",
	"| --- | --- | --- | --- |",
	"| Third floor, north wing | Engineering and design | Monday 14 December | Boxes labelled and at the lift by 8am |",
	"| Fourth floor | Sales | Tuesday 15 December | Keep the cables with the monitors |",
	"",
	"### Later",
	"",
	"- Collect keys",
	"- Return old badges",
	"",
].join("\n");

/** What the reader sees of a document: type sizes, how many lines the header takes, whether the table fits. */
async function measureDocument(page: Page, scope: string) {
	return page.evaluate((selector) => {
		const root = document.querySelector(selector) as HTMLElement;
		const px = (el: Element | null, prop: "fontSize" | "marginTop") =>
			el ? parseFloat(getComputedStyle(el)[prop]) : 0;
		const paragraphs = [...root.querySelectorAll("p")];
		const header = paragraphs.find((p) => p.textContent?.includes("To:")) as HTMLElement;
		// A line is a band of rectangles (bold words have boxes of their own, a few pixels off); only
		// the words count, not the break markers.
		const rects: DOMRect[] = [];
		const walker = document.createTreeWalker(header, NodeFilter.SHOW_TEXT);
		for (let n = walker.nextNode(); n; n = walker.nextNode()) {
			if (n.parentElement?.closest('[data-type="hardbreak"]') || !n.textContent?.trim()) continue;
			const range = document.createRange();
			range.selectNodeContents(n);
			rects.push(...range.getClientRects());
		}
		const lines: number[] = [];
		for (const r of rects.sort((x, y) => x.top - y.top)) {
			if (!lines.length || r.top - lines[lines.length - 1] > 8) lines.push(r.top);
		}
		const table = root.querySelector("table") as HTMLElement;
		const rect = table.getBoundingClientRect();
		return {
			h1: px(root.querySelector("h1"), "fontSize"),
			h2: px(root.querySelector("h2"), "fontSize"),
			h3: px(root.querySelector("h3"), "fontSize"),
			body: px(header, "fontSize"),
			headerLines: lines.length,
			tableFits: rect.right <= root.getBoundingClientRect().right + 1,
		};
	}, scope);
}

for (const phone of [false, true]) {
	test(`${phone ? "phone" : "desktop"}: compact toolbar, matching type, line breaks and a table that fits`, async ({
		page,
		mockOpenAI,
		db,
		session,
	}) => {
		const tag = phone ? "phone" : "desktop";
		if (phone) {
			await page.setViewportSize({ width: 412, height: 915 });
		} else {
			await page.setViewportSize({ width: 1440, height: 900 });
		}
		await useModel(db, session);
		await makeMemo(page, mockOpenAI, phone, OFFICE_MOVE);
		if (phone) await page.getByText("Q3 plan").first().click();
		const panel = page.getByLabel(PANEL);
		await expect(panel.locator(".prose h1")).toBeVisible();
		const reading = await measureDocument(
			page,
			'[aria-label="File panel"] .prose, [aria-label="Pannello del file"] .prose'
		);
		await shot(page, `${tag}-en-light-polish-1-reading`);

		await openEditor(page);
		const editor = panel.locator(".ProseMirror");
		await expect(editor.locator("td").first()).toBeVisible();
		await page.waitForTimeout(400);
		await shot(page, `${tag}-en-light-polish-2-editor`);
		// Cancel and Done share the row of Copy, Download and Export, at its left (not a row of their own).
		const chrome = await panel.evaluate((el) => {
			const box = (selector: string) => {
				const found = el.querySelector(selector);
				if (!found) throw new Error(`${selector} not found`);
				return found.getBoundingClientRect();
			};
			const cancel = box('[data-testid="artifact-editor-cancel"]');
			const done = box('[data-testid="artifact-editor-done"]');
			const exportButton = box('[data-testid="export-button"]');
			const bar = box(".milkdown-top-bar");
			return {
				sameRow:
					Math.abs(cancel.top - exportButton.top) < 12 &&
					Math.abs(done.top - exportButton.top) < 12,
				leftOfExport: done.right < exportButton.left,
				aboveToolbar: done.bottom <= bar.top,
				barTop: bar.top,
			};
		});
		expect(chrome.sameRow).toBe(true);
		expect(chrome.leftOfExport).toBe(true);
		expect(chrome.aboveToolbar).toBe(true);
		const paneWidth = await panel.evaluate((el) => el.getBoundingClientRect().width);
		test
			.info()
			.annotations.push({ type: "pane-width", description: String(Math.round(paneWidth)) });

		// One compact row: every item still in the row sits on one line; the bar is not a stack of rows.
		const bar = await panel.locator(".milkdown-top-bar").evaluate((el) => {
			const kept = [...el.querySelectorAll<HTMLElement>(".top-bar-inner > *")].filter(
				(k) => !k.hasAttribute("data-overflow")
			);
			const buttons = kept.filter((k) => k.classList.contains("top-bar-item"));
			const hidden = el.querySelectorAll(".top-bar-inner [data-overflow].top-bar-item").length;
			return {
				height: el.getBoundingClientRect().height,
				tops: [...new Set(kept.map((k) => Math.round(k.getBoundingClientRect().top)))].length,
				button: buttons[0]?.getBoundingClientRect().width ?? 0,
				buttons: buttons.length,
				hidden,
				scrollW: el.scrollWidth,
				clientW: el.clientWidth,
			};
		});
		test.info().annotations.push({ type: "toolbar", description: JSON.stringify(bar) });
		expect(bar.tops).toBeLessThanOrEqual(2); // the heading list and the buttons may centre a pixel apart
		expect(bar.height).toBeLessThan(phone ? 52 : 44);
		expect(bar.button).toBeLessThanOrEqual(phone ? 32 : 28);
		expect(bar.scrollW).toBeLessThanOrEqual(bar.clientW);
		expect(bar.buttons + bar.hidden).toBe(14);

		// What does not fit sits behind "more", operable from the keyboard, and presses the same buttons.
		const more = panel.locator(".cerea-top-bar-more");
		if (bar.hidden > 0) {
			await expect(more).toBeVisible();
			await more.focus();
			await page.keyboard.press("Enter");
			const menu = panel.locator(".cerea-top-bar-more-menu");
			await expect(menu).toBeVisible();
			await expect(menu.getByRole("menuitem")).toHaveCount(bar.hidden);
			await shot(page, `${tag}-en-light-polish-3-more`);
			await page.keyboard.press("Escape");
			await expect(menu).toHaveCount(0);
			await expect(more).toBeFocused();
			await more.click();
			await menu.getByRole("menuitem", { name: /^(Divider|Separatore)$/ }).click();
			await expect(menu).toHaveCount(0);
			await expect(editor.locator("hr")).toHaveCount(1);
		} else {
			await expect(more).toBeHidden();
		}

		// The editor reads like the reading view: the same type sizes, so Edit does not make it jump.
		const editing = await measureDocument(page, ".cerea-md .ProseMirror");
		expect(editing.h1).toBe(reading.h1);
		expect(editing.h2).toBe(reading.h2);
		expect(editing.h3).toBe(reading.h3);
		expect(editing.body).toBe(reading.body);

		// A single newline is a line break in both views: the header's four lines are four lines.
		expect(reading.headerLines).toBe(4);
		expect(editing.headerLines).toBe(4);

		// The table fits the pane in both; the editor never scrolls sideways.
		const scroller = await panel
			.locator(".cerea-md-scroll")
			.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
		expect(scroller.scroll).toBeLessThanOrEqual(scroller.client);
		expect(editing.tableFits).toBe(true);
		expect(reading.tableFits).toBe(true);
	});
}

for (const variant of [
	{ name: "it-dark-desktop", locale: "it-IT", colorScheme: "dark", phone: false },
	{ name: "it-light-phone", locale: "it-IT", colorScheme: "light", phone: true },
	{ name: "en-dark-phone", locale: "en-US", colorScheme: "dark", phone: true },
] as const) {
	test.describe(`polish screenshots: ${variant.name}`, () => {
		test.use({
			locale: variant.locale,
			colorScheme: variant.colorScheme,
			...(variant.phone
				? {
						viewport: { width: 412, height: 915 },
						userAgent: devices["Pixel 7"].userAgent,
						deviceScaleFactor: 2.6,
						isMobile: true,
						hasTouch: true,
					}
				: {}),
		});
		test("the editor", async ({ page, mockOpenAI, db, session }) => {
			await useModel(db, session);
			if (!variant.phone) await page.setViewportSize({ width: 1440, height: 900 });
			await makeMemo(page, mockOpenAI, variant.phone, OFFICE_MOVE);
			if (variant.phone) await page.getByText("Q3 plan").first().click();
			const panel = page.getByLabel(PANEL);
			await shot(page, `${variant.name}-polish-1-reading`);
			await openEditor(page);
			await expect(panel.locator(".ProseMirror td").first()).toBeVisible();
			await page.waitForTimeout(400);
			await shot(page, `${variant.name}-polish-2-editor`);
			const more = panel.locator(".cerea-top-bar-more");
			if (await more.isVisible()) {
				await more.click();
				await shot(page, `${variant.name}-polish-3-more`);
			}
		});
	});
}

test("desktop: a wide pane keeps the toolbar in one row without a more button", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	await makeMemo(page, mockOpenAI, false, OFFICE_MOVE);
	const panel = page.getByLabel(PANEL);
	// Widen the pane by dragging its grip to the left.
	const grip = await page.getByTestId("side-pane-grip").boundingBox();
	if (!grip) throw new Error("no grip");
	await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
	await page.mouse.down();
	await page.mouse.move(380, grip.y + 40, { steps: 8 });
	await page.mouse.up();
	await openEditor(page);
	await page.waitForTimeout(500);
	await shot(page, "desktop-en-light-polish-4-wide");
	const row = await panel.locator(".milkdown-top-bar").evaluate((el) => ({
		height: el.getBoundingClientRect().height,
		hidden: el.querySelectorAll(".top-bar-inner [data-overflow]").length,
	}));
	const width = await panel.evaluate((el) => el.getBoundingClientRect().width);
	expect(width).toBeGreaterThan(800);
	expect(row.height).toBeLessThan(44);
	expect(row.hidden).toBe(0);
	await expect(panel.locator(".cerea-top-bar-more")).toBeHidden();
});

// ---- Σ is an inline equation in both toolbars; an equation on its own line is a LaTeX code block
// (issue #566, C281)
const SIGMA_DOC =
	"# Notes\n\nUse clear headings today.\n\nThe line above the next one.\n\nLast line here.\n";

async function sigmaSetup(
	page: Page,
	mockOpenAI: { setDefaultScenario: (s: object) => Promise<void> },
	db: Db,
	session: { sessionId: string },
	phone: boolean
) {
	await useModel(db, session);
	if (!phone) await page.setViewportSize({ width: 1440, height: 900 });
	await makeMemo(page, mockOpenAI, phone, SIGMA_DOC);
	if (phone) await page.getByText("Q3 plan").first().click();
	const panel = page.getByLabel(PANEL);
	await openEditor(page);
	return panel;
}

for (const phone of [false, true]) {
	test.describe(`Σ ${phone ? "phone" : "desktop"}`, () => {
		if (phone)
			test.use({
				viewport: { width: 412, height: 915 },
				userAgent: devices["Pixel 7"].userAgent,
				deviceScaleFactor: 2.6,
				isMobile: true,
				hasTouch: true,
			});
		const tag = phone ? "phone" : "desktop";

		test(`${tag}: the top bar's Σ starts an inline equation, the selection toolbar's never turns words into math`, async ({
			page,
			mockOpenAI,
			db,
			session,
		}) => {
			const panel = await sigmaSetup(page, mockOpenAI, db, session, phone);
			const editor = panel.locator('.ProseMirror[role="textbox"]');
			const math = editor.locator('span[data-type="math_inline"]');

			// Selection toolbar: words selected, Σ starts an empty formula after them.
			const word = editor.getByText("Use clear headings today.");
			await word.click();
			await page.evaluate(() => {
				const p = [...document.querySelectorAll(".ProseMirror p")].find((el) =>
					el.textContent?.startsWith("Use clear")
				) as HTMLElement;
				const text = p.firstChild as Text;
				const at = (text.textContent ?? "").indexOf("headings");
				const range = document.createRange();
				range.setStart(text, at);
				range.setEnd(text, at + "headings".length);
				const sel = window.getSelection() as Selection;
				sel.removeAllRanges();
				sel.addRange(range);
			});
			const bar = panel.locator(".milkdown-toolbar");
			await expect(bar).toHaveAttribute("data-show", "true");
			// The bar sits below the selected text: it does not cover the line above.
			await expect
				.poll(async () => {
					const b = await bar.boundingBox();
					const w = await page.evaluate(() => {
						const r = (window.getSelection() as Selection).getRangeAt(0).getBoundingClientRect();
						return { top: r.top, bottom: r.bottom };
					});
					const above = await editor.getByText("# Notes").count();
					void above;
					return b ? b.y >= w.bottom - 0.5 : false;
				})
				.toBe(true);
			await shot(page, `${tag}-sigma-1-selection-toolbar`);
			await bar.getByRole("button", { name: /Inline equation|Formula nel testo/ }).click();
			await expect(math).toHaveCount(1);
			await expect(editor).toContainText("Use clear headings today.");
			await expect(math).not.toContainText("headings");
			// The formula's box takes the cursor: what is typed next goes into the formula.
			const formulaBox = panel.locator(".milkdown-latex-inline-edit .ProseMirror");
			await expect(formulaBox).toBeFocused();
			await shot(page, `${tag}-sigma-2-empty-formula`);
			await page.keyboard.type("x^2");
			await page.keyboard.press("Enter");
			await expect(editor.locator(".katex")).toHaveCount(1);
			// Enter hands the cursor back to the text a frame later: an arrow pressed before that
			// goes to the formula's box, which is still open. Wait for the hand-back.
			await expect(editor).toBeFocused();
			// Back in the text: the formula's editor closes when the cursor moves off it.
			await page.keyboard.press("ArrowRight");
			await expect(panel.locator(".milkdown-latex-inline-edit")).toBeHidden();

			// Top bar: Σ inserts an inline equation at the cursor.
			await editor.getByText("Last line here.").click();
			await page.keyboard.press("End");
			const topBar = panel.locator(".milkdown-top-bar");
			const sigma = topBar.locator('.top-bar-item[aria-label="Inline equation"]');
			if (await sigma.isVisible()) await sigma.click();
			else {
				await topBar.getByRole("button", { name: /More|Altro/ }).click();
				await page.getByRole("menuitem", { name: /Inline equation|Formula nel testo/ }).click();
			}
			await expect(math).toHaveCount(2);
			await expect(editor).toContainText("Last line here.");
			await expect(formulaBox).toBeFocused();
			await page.keyboard.type("y_1");
			await page.keyboard.press("Enter");
			await expect(editor.locator(".katex")).toHaveCount(2);
			await shot(page, `${tag}-sigma-3-inline-equations`);
			await panel.getByTestId("artifact-editor-done").click();
			await expect(panel.getByTestId("artifact-editor")).toHaveCount(0);
			// The edit is stored a moment after the editor closes.
			const saved = () => editsIn(db, "memo").then((e) => e.at(-1)?.content ?? "");
			await expect.poll(saved).toContain("Use clear headings$x^2$ today.");
			expect(await saved()).toContain("Last line here.$y_1$");
		});

		test(`${tag}: an equation on its own line is a LaTeX code block, drawn, and survives save and reopen`, async ({
			page,
			mockOpenAI,
			db,
			session,
		}) => {
			const panel = await sigmaSetup(page, mockOpenAI, db, session, phone);
			const editor = panel.locator('.ProseMirror[role="textbox"]');
			await editor.getByText("Last line here.").click();
			await page.keyboard.press("End");
			await page.keyboard.press("Enter");
			const topBar = panel.locator(".milkdown-top-bar");
			const codeBlock = topBar.locator('.top-bar-item[aria-label="Code block"]');
			if (await codeBlock.isVisible()) await codeBlock.click();
			else {
				await topBar.getByRole("button", { name: /More|Altro/ }).click();
				await page.getByRole("menuitem", { name: /Code block|Blocco di codice/ }).click();
			}
			await panel.locator(".milkdown-code-block .cm-content").click();
			await page.keyboard.type("\\int_0^1 x\\,dx = \\frac12");
			await panel.locator(".language-button").click();
			await panel.locator(".language-list-item", { hasText: "LaTeX" }).click();
			await expect(panel.locator(".milkdown-code-block .katex")).toBeVisible();
			await shot(page, `${tag}-sigma-4-equation-block`);
			await panel.getByTestId("artifact-editor-done").click();
			await expect(panel.getByTestId("artifact-editor")).toHaveCount(0);
			// The edit is stored a moment after the editor closes.
			await expect
				.poll(() => editsIn(db, "memo").then((e) => e.at(-1)?.content ?? ""))
				.toContain("$$\n\\int_0^1 x\\,dx = \\frac12\n$$");
			// Reopened from the chat card, the document shows it as a display equation.
			await page.reload();
			await page
				.locator('[aria-label^="Open file:"], [aria-label^="Apri il file:"]')
				.first()
				.click();
			// A card opens the latest version, which is the user's edit.
			const reopened = page.getByLabel(PANEL);
			await expect(reopened.getByText("v2 / 2")).toBeVisible();
			await expect(reopened.locator(".katex-display")).toBeVisible({ timeout: 30_000 });
			await openEditor(page);
			await expect(reopened.locator(".milkdown-code-block .katex")).toBeVisible();
		});
	});
}

// Screenshots of the Σ buttons in the combinations the tests above do not cover.
for (const [name, options] of [
	["it-dark-desktop", { locale: "it-IT", colorScheme: "dark" as const }],
	[
		"en-dark-phone",
		{
			colorScheme: "dark" as const,
			viewport: { width: 412, height: 915 },
			userAgent: devices["Pixel 7"].userAgent,
			deviceScaleFactor: 2.6,
			isMobile: true,
			hasTouch: true,
		},
	],
] as const) {
	test.describe(`Σ screenshots ${name}`, () => {
		test.use(options);
		test(`the toolbars and the equation entries, ${name}`, async ({
			page,
			mockOpenAI,
			db,
			session,
		}) => {
			const phone = name.endsWith("phone");
			const panel = await sigmaSetup(page, mockOpenAI, db, session, phone);
			const editor = panel.locator('.ProseMirror[role="textbox"]');
			await editor.getByText("Use clear headings today.").dblclick({ position: { x: 90, y: 8 } });
			await expect(panel.locator(".milkdown-toolbar")).toHaveAttribute("data-show", "true");
			await shot(page, `${name}-sigma-1-selection-toolbar`);
			await panel
				.locator(".milkdown-toolbar")
				.getByRole("button", { name: /Inline equation|Formula nel testo/ })
				.click();
			await expect(editor.locator('span[data-type="math_inline"]')).toHaveCount(1);
			await expect(panel.locator(".milkdown-latex-inline-edit .ProseMirror")).toBeFocused();
			await shot(page, `${name}-sigma-2-empty-formula`);
			await page.keyboard.type("x^2");
			await page.keyboard.press("Enter");
			// Enter hands the cursor back to the text a frame later (see the test above).
			await expect(editor).toBeFocused();
			await page.keyboard.press("ArrowRight");
			await expect(panel.locator(".milkdown-latex-inline-edit")).toBeHidden();
			await editor.getByText("Last line here.").click();
			await page.keyboard.press("End");
			await page.keyboard.press("Enter");
			await page.keyboard.type("/");
			await expect(panel.locator(".milkdown-slash-menu")).toBeVisible();
			await page.keyboard.type("equ");
			await shot(page, `${name}-sigma-3-slash-menu`);
		});
	});
}
