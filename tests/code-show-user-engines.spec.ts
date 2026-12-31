/**
 * A file the agent shows becomes a card, on every engine galopin runs: the real app, the real
 * galopin and the real engine, with only the model and the identity provider mocked. The card
 * depends on all of them agreeing on what the call is named and what it answers, which the
 * stand-in machine of `code-show-user.spec.ts` cannot tell.
 *
 * An engine that is not on the box is skipped: opencode is looked up on PATH, goose and Vibe are
 * named by GALOPIN_GOOSE_BIN and GALOPIN_VIBE_BIN.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test, expect, E2E_APP_BASE, openComputers, sidebarComputer } from "./fixtures";
import { opencodeAvailable, seedUser, startMachine, type Machine } from "./machineHarness";
import { paneButton } from "./codePanes";

/** A page, a text file (one of the kinds only a `view` names) and a Word document (a download). */
const SHOWN = [
	{ path: "luma.html", title: "Luma" },
	{ path: "notes.txt", title: "Notes", note: "Two lines" },
	{ path: "report.docx" },
];
/** How each engine's model calls the tool: Vibe's writes a program. */
const callsOf = (name: string) =>
	SHOWN.map((args, i) => ({ id: `call_${i}`, name, arguments: JSON.stringify(args) }));
const program = SHOWN.map(
	(args) => `  await tools.mcp_galopin.show_user(${JSON.stringify(args)});`
);
const ENGINES = [
	{ id: "opencode", there: opencodeAvailable(), calls: callsOf("show_user") },
	{
		id: "goose",
		there: Boolean(process.env.GALOPIN_GOOSE_BIN),
		calls: callsOf("galopin__show_user"),
	},
	{
		id: "vibe",
		there: Boolean(process.env.GALOPIN_VIBE_BIN),
		calls: [
			{
				id: "call_0",
				name: "run_typescript",
				arguments: JSON.stringify({
					code: ["async function main() {", ...program, "  return 'shown';", "}"].join("\n"),
				}),
			},
		],
	},
] as const;

test.describe("a shown file gets its card on a real engine", () => {
	test.describe.configure({ timeout: 180_000 });

	let machine: Machine | null = null;
	// eslint-disable-next-line no-empty-pattern
	test.afterEach(async ({}, testInfo) => {
		if (machine && testInfo.status !== testInfo.expectedStatus) {
			writeFileSync(testInfo.outputPath("galopin.log"), machine.logs());
		}
		await machine?.stop();
		machine = null;
	});

	for (const engine of ENGINES) {
		test(engine.id, async ({ page, db, session, mockOpenAI }) => {
			test.skip(!engine.there, `needs ${engine.id}`);
			const sub = `e2e-${randomUUID()}`;
			await seedUser(db, session.sessionId, sub);
			machine = await startMachine({
				sub,
				...(engine.id === "opencode" ? {} : { engine: engine.id }),
			});
			writeFileSync(join(machine.workspace, "luma.html"), "<h1>Luma is here</h1>");
			writeFileSync(join(machine.workspace, "notes.txt"), "one\ntwo\n");
			writeFileSync(join(machine.workspace, "report.docx"), Buffer.from("PK\u0003\u0004\0"));
			await mockOpenAI.setDefaultScenario({
				toolCalls: [...engine.calls],
				content: ["Have a look."],
				finishReason: "stop",
				usage: { prompt_tokens: 100, completion_tokens: 10 }, // Vibe refuses a reply without it
			});

			await page.goto(`${E2E_APP_BASE}/code`);
			await openComputers(page);
			await expect(sidebarComputer(page, machine.name)).toBeVisible({ timeout: 60_000 });
			const confirm = page.getByRole("button", { name: "Confirm this computer" });
			await confirm.click();
			await page.getByRole("button", { name: "Add a workspace to this computer" }).click();
			await page.getByLabel("Directory on the computer").fill(machine.workspace);
			await page.getByRole("dialog").getByRole("button", { name: "Add workspace" }).click();
			await page.getByRole("button", { name: "Start a session in this workspace" }).click();
			await page.getByRole("button", { name: "Start session" }).click();
			await expect(page.getByRole("dialog")).toHaveCount(0);
			await expect(page.getByRole("combobox")).toBeEnabled({ timeout: 30_000 });
			await page.getByRole("combobox").fill("show me the page");
			await page.getByRole("button", { name: "Send message" }).click();

			// goose asks before each call of a tool it did not bring itself
			for (let i = 0; engine.id === "goose" && i < SHOWN.length; i++) {
				await page.getByRole("button", { name: "Allow once" }).first().click();
				await expect(page.getByText(/^Allowed/)).toHaveCount(i + 1);
			}
			const card = page.getByRole("button", { name: "Open file: Luma" });
			const notes = page.getByRole("button", { name: "Open file: Notes" });
			const report = page.getByRole("button", { name: "Open report.docx in panel" });
			await expect(page.getByText("Have a look.")).toBeVisible({ timeout: 60_000 });
			await expect(card).toBeVisible();
			await expect(notes).toBeVisible();
			await expect(report).toBeVisible();
			await (await paneButton(page, "Artifacts")).click();
			await expect(page.getByTestId("code-artifact")).toHaveCount(SHOWN.length);

			await page.reload();
			await expect(card).toBeVisible({ timeout: 30_000 });
			await expect(notes).toBeVisible();
			await card.click();
			await expect(page.frameLocator("aside iframe[sandbox]").getByRole("heading")).toHaveText(
				"Luma is here"
			);
		});
	}
});
