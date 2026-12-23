/**
 * Native documents, your own edit in the chat (C282, issue #575): a hand edit of a document or a
 * table is a card on the user's side of the chat at the time of the edit, every card opens the
 * latest version (editable), an older version is read-only with a link to the newer one, and the
 * assistant's card says a newer version exists. Screenshots go to SHOTS_DIR when set.
 */
import { mkdirSync } from "node:fs";
import { devices } from "playwright/test";
import { test, expect, E2E_APP_BASE, stubCodeStatus } from "./fixtures.ts";
import type { Db } from "mongodb";
import type { Page } from "playwright/test";

const TOOL_MODEL = "test-org/artifact-tool";
const PANEL = /^(File panel|Pannello del file)$/;
const SHOTS = process.env.SHOTS_DIR;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const MEMO = [
	"# Q3 plan",
	"",
	"A short memo for the team.",
	"",
	"## Goals",
	"",
	"- Ship the editor",
	"",
].join("\n");
const CSV = "Region,Sales\nNorth,10\nSouth,20\n";

type Mock = { setDefaultScenario: (s: object) => Promise<void> };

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
const assistantReplies = (page: Page) => page.locator('[data-message-role="assistant"]');

async function make(page: Page, mock: Mock, kind: "memo" | "table", phone = false) {
	const table = kind === "table";
	await mock.setDefaultScenario({
		toolCalls: [
			call("c1", {
				command: "create",
				identifier: table ? "sales" : "memo",
				type: table ? "table" : "markdown",
				title: table ? "Sales" : "Q3 plan",
				content: table ? CSV : MEMO,
			}),
		],
		content: ["Here", " it is", "."],
		chunkDelayMs: 10,
	});
	await page.goto(`${E2E_APP_BASE}/`);
	await send(page, table ? "make me a sales table" : "write me a one-page memo");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	await expect(assistantReplies(page).last()).toContainText("Here it is.", { timeout: 30_000 });
	const panel = page.getByLabel(PANEL);
	if (phone) {
		// On a phone the pane stays closed until a tap opens the card.
		await page
			.getByText(table ? "Sales" : "Q3 plan")
			.first()
			.click();
	} else {
		await expect(panel).toBeVisible({ timeout: 30_000 });
	}
	return panel;
}

/** One editing session of the document: type a few words, Done. */
async function editMemo(page: Page, words: string) {
	const panel = page.getByLabel(PANEL);
	await panel.getByTestId("artifact-edit-button").click();
	await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
		timeout: 20_000,
	});
	await panel.locator(".ProseMirror").getByText("Ship the editor").click();
	await page.keyboard.press("End");
	await page.keyboard.insertText(words);
	await panel.getByTestId("artifact-editor-done").click();
	await expect(panel.getByTestId("artifact-edit-button")).toBeVisible({ timeout: 15_000 });
}

async function editTable(page: Page, value: string) {
	const panel = page.getByLabel(PANEL);
	await panel.getByTestId("table-edit").click();
	await panel.locator('[data-row-id] textarea[data-col="0"]').first().fill(value);
	await panel.getByTestId("table-edit-done").click();
	await expect(panel.getByText("v2 / 2")).toBeVisible({ timeout: 15_000 });
}

async function closePanel(page: Page, phone: boolean) {
	if (phone) await page.keyboard.press("Escape");
	else await page.getByRole("button", { name: /^(Close panel|Chiudi il pannello)/ }).click();
	await expect(page.getByLabel(PANEL)).toBeHidden();
}

async function boxOf(locator: ReturnType<Page["locator"]>) {
	const box = await locator.boundingBox();
	if (!box) throw new Error("not on screen");
	return box;
}
/**
 * The tops of the last question, the card and one answer, read in one frame: a chat just loaded
 * still scrolls to its end, and reads made one after another can show an order never on screen.
 */
async function places(page: Page, answer: "first" | "last") {
	await expect(page.getByTestId("artifact-edit-card")).toBeVisible({ timeout: 30_000 });
	return page.evaluate((answer) => {
		const top = (selector: string, index: number) => {
			const found = [...document.querySelectorAll(selector)].at(index);
			if (!found) throw new Error(`not on screen: ${selector}`);
			return found.getBoundingClientRect().top;
		};
		return {
			asked: top('[data-message-type="user"]', -1),
			edited: top('[data-testid="artifact-edit-card"]', 0),
			reply: top('[data-message-role="assistant"]', answer === "first" ? 0 : -1),
		};
	}, answer);
}

test("document: your edit is a card on your side, cards open the latest, an older version is read-only", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	const panel = await make(page, mockOpenAI, "memo");
	const modelCard = page.getByRole("button", { name: /Open file: Q3 plan/ });
	await expect(page.getByTestId("artifact-edit-card")).toHaveCount(0);
	await expect(page.getByTestId("artifact-card-newer")).toHaveCount(0);

	await editMemo(page, " by-hand");
	// The card is on the user's side (the right), after the assistant's answer, and says v2.
	const card = page.getByTestId("artifact-edit-card");
	await expect(card).toBeVisible({ timeout: 15_000 });
	await expect(card).toContainText("Q3 plan");
	await expect(card).toContainText("You edited · v2");
	const cardBox = await boxOf(card);
	const modelBox = await boxOf(modelCard);
	expect(cardBox.y).toBeGreaterThan(modelBox.y);
	expect(cardBox.x + cardBox.width).toBeGreaterThan(modelBox.x + modelBox.width + 40);
	// The assistant's card says a newer version exists.
	await expect(modelCard.getByTestId("artifact-card-newer")).toHaveText("Newer version");
	await shot(page, "desktop-en-light-1-card-after-edit");

	// Another question: the card stays where the edit happened, before it, and survives a reload.
	await mockOpenAI.setDefaultScenario({ content: ["Glad", " to help", "."], chunkDelayMs: 10 });
	await send(page, "thanks, that helps");
	await expect(assistantReplies(page).last()).toContainText("Glad to help.", { timeout: 30_000 });
	let shown = await places(page, "first");
	expect(shown.reply).toBeLessThan(shown.edited);
	expect(shown.edited).toBeLessThan(shown.asked);
	await page.reload();
	await expect(page.getByTestId("artifact-edit-card")).toBeVisible({ timeout: 30_000 });
	shown = await places(page, "first");
	expect(shown.edited).toBeLessThan(shown.asked);
	await expect(page.getByTestId("artifact-card-newer")).toHaveCount(1);

	// Every card opens the latest version, editable.
	for (const opener of [
		() => page.getByRole("button", { name: /Open file: Q3 plan/ }),
		() => page.getByTestId("artifact-edit-card"),
	]) {
		const pane = page.getByLabel(PANEL);
		if (await pane.isVisible()) await closePanel(page, false);
		await opener().click();
		await expect(pane.getByText("v2 / 2")).toBeVisible({ timeout: 15_000 });
		await expect(pane).toContainText("by-hand");
		await expect(pane.getByTestId("artifact-edit-button")).toBeVisible();
		await expect(pane.getByTestId("newer-version-note")).toHaveCount(0);
	}

	// An older version is read-only and says where the newer one is.
	await panel.getByRole("button", { name: "Previous version" }).click();
	await expect(panel.getByText("v1 / 2")).toBeVisible();
	await expect(panel.getByTestId("newer-version-note")).toContainText("A newer version exists.");
	await expect(panel.getByTestId("artifact-edit-button")).toHaveCount(0);
	await expect(panel).not.toContainText("by-hand");
	await shot(page, "desktop-en-light-2-older-version");
	await panel.getByTestId("open-newer-version").click();
	await expect(panel.getByText("v2 / 2")).toBeVisible();
	await expect(panel.getByTestId("artifact-edit-button")).toBeVisible();
	await expect(panel).toContainText("by-hand");
});

test("a turn from another window: your last words are saved first, and their card follows your question", async ({
	page,
	context,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	await make(page, mockOpenAI, "memo");
	const panel = page.getByLabel(PANEL);
	await panel.getByTestId("artifact-edit-button").click();
	await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
		timeout: 20_000,
	});
	await panel.locator(".ProseMirror").getByText("Ship the editor").click();
	await page.keyboard.press("End");
	await page.keyboard.insertText(" typed-before");

	const other = await context.newPage();
	await stubCodeStatus(other);
	await other.setViewportSize({ width: 1440, height: 900 });
	await other.goto(page.url());
	await expect(assistantReplies(other).last()).toContainText("Here it is.", { timeout: 30_000 });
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
	await expect(assistantReplies(other).last()).toContainText("Retitled.", { timeout: 60_000 });
	await expect(panel.getByTestId("artifact-editor")).toHaveAttribute("data-state", "ready", {
		timeout: 40_000,
	});
	await panel.getByTestId("artifact-editor-cancel").click();
	await expect(panel.getByText("v3 / 3")).toBeVisible({ timeout: 15_000 });

	// The edit was saved before the assistant's turn: its card is after the question that started
	// the turn and before the answer to it.
	for (const view of [page, other]) {
		if (view === other) await other.reload();
		const card = view.getByTestId("artifact-edit-card");
		await expect(card).toBeVisible({ timeout: 30_000 });
		await expect(card).toContainText("You edited · v2");
		const { asked, edited, reply } = await places(view, "last");
		expect(asked).toBeLessThan(edited);
		expect(edited).toBeLessThan(reply);
	}
	await shot(page, "desktop-en-light-3-edit-before-turn");
});

test("deleting earlier versions: the card of your edit says so and opens the current one", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	const panel = await make(page, mockOpenAI, "memo");
	await editMemo(page, " by-hand");
	await expect(page.getByTestId("artifact-edit-card")).toBeVisible({ timeout: 15_000 });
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
		chunkDelayMs: 10,
	});
	await send(page, "change the title to Q4");
	await expect(assistantReplies(page).last()).toContainText("Retitled.", { timeout: 60_000 });
	await expect(panel.getByText("v3 / 3")).toBeVisible({ timeout: 15_000 });
	await panel.getByTestId("delete-older-versions").click();
	await page.getByTestId("delete-older-confirm").click();
	await expect(panel.getByTestId("delete-older-note")).toBeVisible({ timeout: 15_000 });
	const deleted = page.getByTestId("artifact-edit-card-deleted");
	await expect(deleted).toContainText("This version was deleted");
	await closePanel(page, false);
	await deleted.getByRole("button", { name: "Open the current version" }).click();
	await expect(panel).toContainText("Q4 plan");
	await expect(panel.getByTestId("artifact-edit-button")).toBeVisible();
});

test("table: your edit is a card too, and the cards open the latest grid", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session);
	await page.setViewportSize({ width: 1440, height: 900 });
	const panel = await make(page, mockOpenAI, "table");
	await expect(panel.getByTestId("table-grid")).toBeVisible({ timeout: 30_000 });
	await editTable(page, "Northwest");
	const card = page.getByTestId("artifact-edit-card");
	await expect(card).toBeVisible({ timeout: 15_000 });
	await expect(card).toContainText("Sales");
	await expect(card).toContainText("You edited · v2");
	const modelCard = page.getByRole("button", { name: /Open file: Sales/ });
	await expect(modelCard.getByTestId("artifact-card-newer")).toBeVisible();
	await shot(page, "desktop-en-light-4-table-card");
	await page.reload();
	await expect(page.getByTestId("artifact-edit-card")).toBeVisible({ timeout: 30_000 });

	for (const opener of [
		() => page.getByRole("button", { name: /Open file: Sales/ }),
		() => page.getByTestId("artifact-edit-card"),
	]) {
		const pane = page.getByLabel(PANEL);
		if (await pane.isVisible()) await closePanel(page, false);
		await opener().click();
		await expect(pane.getByText("v2 / 2")).toBeVisible({ timeout: 15_000 });
		await expect(pane.getByTestId("table-grid")).toContainText("Northwest");
		await expect(pane.getByTestId("table-edit")).toBeVisible();
	}
	await panel.getByRole("button", { name: "Previous version" }).click();
	await expect(panel.getByTestId("newer-version-note")).toBeVisible();
	await expect(panel.getByTestId("table-edit")).toHaveCount(0);
	await expect(panel.getByTestId("table-grid")).not.toContainText("Northwest");
	await panel.getByTestId("open-newer-version").click();
	await expect(panel.getByTestId("table-edit")).toBeVisible();
});

// ---- screenshots, and the words in Italian: desktop and phone, light and dark
for (const variant of [
	{ name: "desktop-en-light", phone: false, locale: "en-US", scheme: "light" as const },
	{ name: "desktop-it-dark", phone: false, locale: "it-IT", scheme: "dark" as const },
	{ name: "phone-en-light", phone: true, locale: "en-US", scheme: "light" as const },
	{ name: "phone-it-dark", phone: true, locale: "it-IT", scheme: "dark" as const },
]) {
	test.describe(`screens: ${variant.name}`, () => {
		test.use({
			locale: variant.locale,
			colorScheme: variant.scheme,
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
		test("the chat with your edit, and an older version", async ({
			page,
			mockOpenAI,
			db,
			session,
		}) => {
			const it = variant.locale === "it-IT";
			await useModel(db, session);
			if (!variant.phone) await page.setViewportSize({ width: 1440, height: 900 });
			const panel = await make(page, mockOpenAI, "memo", variant.phone);
			await editMemo(page, " by-hand");
			if (variant.phone) await closePanel(page, true);
			const card = page.getByTestId("artifact-edit-card");
			await expect(card).toBeVisible({ timeout: 15_000 });
			await expect(card).toContainText(it ? "Hai modificato · v2" : "You edited · v2");
			await expect(page.getByTestId("artifact-card-newer")).toHaveText(
				it ? "Versione più recente" : "Newer version"
			);
			await shot(page, `${variant.name}-5-chat-with-edit`);
			await card.click();
			const pane = page.getByLabel(PANEL);
			await expect(pane).toContainText("by-hand");
			await panel
				.getByRole("button", { name: it ? "Versione precedente" : "Previous version" })
				.click();
			await expect(panel.getByTestId("newer-version-note")).toContainText(
				it ? "Esiste una versione più recente." : "A newer version exists."
			);
			await shot(page, `${variant.name}-6-older-version`);
		});
	});
}
