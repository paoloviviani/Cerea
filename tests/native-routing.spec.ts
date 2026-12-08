/**
 * Native documents, routing and light-path exports (ADR 0136, C273): the model's tools carry the one
 * document rule; a Markdown deck becomes an editable PowerPoint file and a table becomes an Excel file
 * through the document service (stood in by the mock); an HTML deck has no PowerPoint button.
 */
import { readFile } from "node:fs/promises";
import { test, expect, E2E_APP_BASE } from "./fixtures.ts";
import { MOCK_CREATED_PPTX, MOCK_CREATED_XLSX, MOCK_DOCUMENTS_PORT } from "./mock-documents.ts";
import type { Db } from "mongodb";
import type { Page } from "playwright/test";

const TOOL_MODEL = "test-org/artifact-tool";
const PANEL_LABEL = "File panel";

async function useModel(db: Db, session: { sessionId: string }, model: string) {
	await db
		.collection("settings")
		.updateOne({ sessionId: session.sessionId }, { $set: { activeModel: model } });
}

async function send(page: Page, text: string) {
	await page.getByPlaceholder("Ask anything").fill(text);
	await page.getByRole("button", { name: "Send message" }).click();
}

const MARKDOWN_DECK = [
	"---",
	"title: Quarterly review",
	"theme: cerea",
	"---",
	"# Quarterly review",
	"",
	"Where we are",
	"",
	"Note: Welcome everyone.",
	"",
	"---",
	"",
	"## Three things",
	"",
	"- Revenue grew",
	"- Support load fell",
	"",
	"---",
	"",
	"## Numbers",
	"",
	"| Region | Sales |",
	"| - | - |",
	"| North | 10 |",
].join("\n");

const HTML_DECK =
	"<section><h2>Interactive</h2><p>Hello</p></section><section><h2>Two</h2></section>";

const CSV = 'name,amount,note\nbravo,20,"second, place"\nalpha,7,first\ncharlie,10,third\n';

async function documentCalls(request: import("playwright/test").APIRequestContext) {
	return (await (
		await request.get(`http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/calls`)
	).json()) as Array<{ path: string; body: string }>;
}

async function makeArtifact(
	page: Page,
	mockOpenAI: { setDefaultScenario: (s: never) => Promise<void> },
	args: { identifier: string; type: string; title: string; content: string },
	ask: string
) {
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: `call_${args.identifier}`,
				name: "artifact",
				arguments: JSON.stringify({ command: "create", ...args }),
			},
		],
		content: ["Here", " it", " is", "."],
		chunkDelayMs: 10,
	} as never);
	await page.goto(`${E2E_APP_BASE}/`);
	await send(page, ask);
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	const panel = page.getByLabel(PANEL_LABEL, { exact: true });
	await expect(panel).toBeVisible({ timeout: 30_000 });
	await expect(page.getByText("Here it is.")).toBeVisible({ timeout: 30_000 });
	return panel;
}

test("the model's tools carry the one routing rule: native by default, Office on a named need", async ({
	page,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session, TOOL_MODEL);
	await mockOpenAI.setDefaultScenario({ content: ["Ok", "."], chunkDelayMs: 10 });
	await page.goto(`${E2E_APP_BASE}/`);
	await send(page, "write me a one-page memo");
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
	await expect(page.getByText("Ok.")).toBeVisible({ timeout: 30_000 });

	const requests = await mockOpenAI.requests();
	const chat = requests.filter((r) => r.path.includes("chat/completions") && r.stream);
	expect(chat.length).toBeGreaterThan(0);
	const body = JSON.stringify(chat.at(-1)?.body ?? {});
	// the artifact tool's guidance carries the rule
	expect(body).toContain("native by default");
	expect(body).toContain("Never ask which");
	// the document tool is the Office side of it
	expect(body).toContain("for a document to read here write a markdown artifact");
	// and a Markdown deck is the deck
	expect(body).toContain("Markdown with slides separated by a line of ---");
});

test("a Markdown deck downloads as an editable PowerPoint file; an HTML deck has no such button", async ({
	page,
	request,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session, TOOL_MODEL);
	await request.post(`http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/reset`, { data: {} });
	const panel = await makeArtifact(
		page,
		mockOpenAI,
		{ identifier: "review", type: "slides", title: "Quarterly review", content: MARKDOWN_DECK },
		"make me a deck about the quarter"
	);
	const frame = panel.frameLocator("iframe[title='Slides']");
	await expect(frame.getByRole("heading", { name: "Quarterly review", level: 1 })).toBeVisible({
		timeout: 30_000,
	});

	const download = page.waitForEvent("download");
	await panel.getByTestId("slides-pptx").click();
	const file = await download;
	expect(file.suggestedFilename()).toBe("Quarterly-review.pptx");
	expect(Buffer.from(await readFile((await file.path()) as string))).toEqual(MOCK_CREATED_PPTX);

	// What the service was asked to build: a title slide, a bullets slide and a table slide, notes kept
	const made = (await documentCalls(request)).find((c) => c.path === "/v1/create");
	expect(made?.body).toContain('"format":"pptx"');
	expect(made?.body).toContain('"layout":"title"');
	expect(made?.body).toContain('"subtitle":"Where we are"');
	expect(made?.body).toContain('"notes":"Welcome everyone."');
	expect(made?.body).toContain('"type":"table"');
	await expect(panel.getByTestId("slides-pptx-note")).toHaveCount(0);

	// An HTML deck is a web page: no PowerPoint button
	await mockOpenAI.setDefaultScenario({
		toolCalls: [
			{
				id: "call_html_deck",
				name: "artifact",
				arguments: JSON.stringify({
					command: "create",
					identifier: "interactive",
					type: "slides",
					title: "Interactive",
					content: HTML_DECK,
				}),
			},
		],
		content: ["Done", "."],
		chunkDelayMs: 10,
	} as never);
	await send(page, "now an interactive animated deck");
	await expect(page.getByText("Done.")).toBeVisible({ timeout: 30_000 });
	const second = panel.frameLocator("iframe[title='Slides']");
	await expect(second.getByRole("heading", { name: "Interactive" })).toBeVisible({
		timeout: 30_000,
	});
	await expect(panel.getByTestId("slides-pptx")).toHaveCount(0);
});

const COLUMNS_DECK = [
	"# Columns",
	"",
	"---",
	"",
	"## Before and after",
	"",
	"- Reports took a day",
	"- One copy per team",
	"",
	"|||",
	"",
	"- Reports take minutes",
	"- One shared source",
	"",
	"---",
	"",
	"## Written in HTML",
	"",
	'<div style="display:flex"><ul><li>Left item</li></ul><p>Right text</p></div>',
].join("\n");

test("a two-column slide shows as columns and exports as Two Content; a slide written in HTML is named before the download", async ({
	page,
	request,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session, TOOL_MODEL);
	await request.post(`http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/reset`, { data: {} });
	const panel = await makeArtifact(
		page,
		mockOpenAI,
		{ identifier: "cols", type: "slides", title: "Columns", content: COLUMNS_DECK },
		"make me a deck with two columns"
	);
	const frame = panel.frameLocator("iframe[title='Slides']");
	await expect(frame.getByRole("heading", { name: "Columns", level: 1 })).toBeVisible({
		timeout: 30_000,
	});
	await panel.getByRole("button", { name: "Next slide" }).click();
	await expect(frame.locator(".cerea-cols .cerea-col")).toHaveCount(2);
	await expect(frame.locator(".cerea-col").first().getByText("Reports took a day")).toBeVisible();
	await expect(frame.locator(".cerea-col").last().getByText("One shared source")).toBeVisible();
	await expect(frame.locator("section.present")).not.toContainText("|||");

	// Slide 3 was written in HTML: the person is told which slide, and can still download
	await panel.getByTestId("slides-pptx").click();
	const warning = panel.getByTestId("slides-pptx-custom");
	await expect(warning).toBeVisible();
	await expect(warning).toContainText("Slide 3 has a custom layout");
	await expect(warning).not.toContainText("Slide 2");
	const download = page.waitForEvent("download");
	await panel.getByTestId("slides-pptx-custom-go").click();
	expect((await download).suggestedFilename()).toBe("Columns.pptx");
	await expect(warning).toHaveCount(0);

	const made = (await documentCalls(request)).find((c) => c.path === "/v1/create");
	expect(made?.body).toContain('"layout":"two_content"');
	expect(made?.body).toContain('"body_right"');
	expect(made?.body).toContain("Right text");
});

test("a table downloads as an Excel workbook with a styled header, filter and frozen row", async ({
	page,
	request,
	mockOpenAI,
	db,
	session,
}) => {
	await useModel(db, session, TOOL_MODEL);
	await request.post(`http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/reset`, { data: {} });
	const panel = await makeArtifact(
		page,
		mockOpenAI,
		{ identifier: "sales", type: "table", title: "Sales", content: CSV },
		"make me a sales table"
	);
	await expect(panel.getByTestId("table-grid")).toBeVisible({ timeout: 30_000 });

	const download = page.waitForEvent("download");
	await panel.getByTestId("table-export-excel").click();
	const file = await download;
	expect(file.suggestedFilename()).toBe("Sales.xlsx");
	expect(Buffer.from(await readFile((await file.path()) as string))).toEqual(MOCK_CREATED_XLSX);

	const made = (await documentCalls(request)).find((c) => c.path === "/v1/create");
	expect(made?.body).toContain('"format":"xlsx"');
	expect(made?.body).toContain('"header":true');
	expect(made?.body).toContain('"freeze":"A2"');
	expect(made?.body).toContain('"autofilter":"A1:C4"');
	// plain numbers go in as numbers, the quoted comma stays one cell
	expect(made?.body).toContain('["bravo",20,"second, place"]');
});
