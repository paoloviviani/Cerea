/**
 * Several agents on one computer (ADR 0180): the real app and the real galopin, which finds the
 * real opencode, goose and Vibe by itself. Only the model and the identity provider are mocked.
 * The stand-in machine of the other specs cannot tell whether the two sides agree on the names
 * of the agents, nor whether each one really starts.
 *
 * Skipped unless all three are on the box: opencode is looked up on PATH, goose and Vibe are
 * named by GALOPIN_GOOSE_BIN and GALOPIN_VIBE_BIN.
 */
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { test, expect, E2E_APP_BASE, openComputers, sidebarComputer } from "./fixtures";
import { opencodeAvailable, seedUser, startMachine, type Machine } from "./machineHarness";

const there =
	opencodeAvailable() &&
	Boolean(process.env.GALOPIN_GOOSE_BIN) &&
	Boolean(process.env.GALOPIN_VIBE_BIN);

test.describe("several agents on one computer", () => {
	test.skip(!there, "needs opencode, goose and Vibe");
	test.describe.configure({ timeout: 150_000 });

	let machine: Machine | null = null;
	// eslint-disable-next-line no-empty-pattern
	test.afterEach(async ({}, testInfo) => {
		if (machine && testInfo.status !== testInfo.expectedStatus) {
			writeFileSync(testInfo.outputPath("galopin.log"), machine.logs());
		}
		await machine?.stop();
		machine = null;
	});

	test("are all found and listed, answer, and one can be made the default", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const sub = `e2e-${randomUUID()}`;
		await seedUser(db, session.sessionId, sub);
		machine = await startMachine({ sub, engine: "all" });
		await mockOpenAI.setDefaultScenario({
			content: ["Hello from the model."],
			finishReason: "stop",
			usage: { prompt_tokens: 100, completion_tokens: 10 }, // Vibe refuses a reply without it
		});

		await page.goto(`${E2E_APP_BASE}/code`);
		await openComputers(page);
		await expect(sidebarComputer(page, machine.name)).toBeVisible({ timeout: 60_000 });
		await page.getByRole("button", { name: "Confirm this computer" }).click();
		await page.getByRole("button", { name: "Add a workspace to this computer" }).click();
		await page.getByLabel("Directory on the computer").fill(machine.workspace);
		await page.getByRole("dialog").getByRole("button", { name: "Add workspace" }).click();
		await expect(page.getByRole("dialog")).toHaveCount(0);

		const workspace = page.url();

		await page.goto(`${E2E_APP_BASE}/code`);
		const block = page.getByTestId("computer-agents-block").first();
		const toggle = block.locator("button[aria-expanded]").first();
		await expect(toggle).toHaveAttribute("aria-expanded", "false");
		await toggle.click();
		const agents = block.getByTestId("computer-agent");
		await expect(agents).toHaveCount(3, { timeout: 90_000 });
		for (const name of ["opencode", "goose", "Vibe"]) {
			const row = agents.filter({ hasText: name });
			await expect(row).toContainText("Uses Cerea's settings", { timeout: 90_000 });
			await expect(row).toContainText("Add Cerea's tools");
		}
		await expect(agents.filter({ hasText: "opencode" })).toContainText("Default");

		for (const engine of ["goose", "vibe", "opencode"]) {
			await page.goto(workspace);
			await page.getByRole("button", { name: "New session", exact: true }).click();
			const choice = page.locator("#agent-provider");
			await expect(choice.locator("optgroup, option")).not.toHaveCount(0);
			await choice.selectOption(
				(await choice
					.locator("option")
					.evaluateAll(
						(options, wanted) =>
							(options as HTMLOptionElement[]).find((o) => o.value.toLowerCase().includes(wanted))
								?.value,
						engine
					)) ?? `no ${engine}`
			);
			await page.getByRole("button", { name: "Start session" }).click();
			await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 60_000 });
			await expect(page.getByRole("combobox")).toBeEnabled({ timeout: 30_000 });
			await page.getByRole("combobox").fill(`hello ${engine}`);
			await page.getByRole("button", { name: "Send message" }).click();
			await expect(page.getByText("Hello from the model.").first()).toBeVisible({
				timeout: 60_000,
			});
		}

		// The list stays open once opened.
		await page.goto(`${E2E_APP_BASE}/code`);
		await expect(agents).toHaveCount(3);

		// A profile names its agent.
		await block.getByRole("button", { name: "New profile" }).click();
		const dialog = page.getByRole("dialog");
		await dialog.getByLabel("Profile 1 name").fill("quick");
		await dialog.getByLabel("Profile 1 agent").selectOption("goose");
		await dialog.getByRole("button", { name: "Save" }).click();
		await expect(dialog.getByRole("status")).toBeVisible({ timeout: 30_000 });
		await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
		await expect(block.getByTestId("computer-profile")).toContainText("quick");
		await expect(block.getByTestId("computer-profile")).toContainText("goose");

		await block.getByRole("button", { name: "Actions for goose" }).click();
		await page.getByRole("menuitem", { name: "Make default" }).click();
		await expect(agents.filter({ hasText: "goose" })).toContainText("Default", {
			timeout: 30_000,
		});
		await expect(agents.filter({ hasText: "opencode" })).not.toContainText("Default");
	});
});
