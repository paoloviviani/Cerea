/**
 * Whose settings an agent uses, Cerea's tools for it, and a session open in a terminal
 * (ADR 0180), against the real app with a stand-in machine playing galopin.
 */
import { randomUUID } from "node:crypto";
import {
	test,
	expect,
	E2E_APP_BASE,
	E2E_APP_URL,
	MOCK_OIDC_ISSUER,
	openComputers,
	sidebarComputer,
} from "./fixtures";
import { seedUser } from "./machineHarness";
import { FakeMachine } from "./fake-machine";
import { OpError } from "../src/lib/types/machineProtocol";

async function connectFakeMachine(sub: string, name: string) {
	const res = await fetch(`${MOCK_OIDC_ISSUER}/__control/mint`, {
		method: "POST",
		body: JSON.stringify({ sub }),
	});
	const { access_token: token } = (await res.json()) as { access_token: string };
	const fake = new FakeMachine(
		`${E2E_APP_URL.replace(/^http/, "ws")}/api/v2/code/machine`,
		{
			authorization: `Bearer ${token}`,
			"x-pystino-machine-id": randomUUID(),
			"x-pystino-machine-name": name,
		},
		{
			agents: [
				{
					engine: "opencode",
					default: true,
					setup: "cerea",
					canChangeSetup: true,
					tools: "missing",
				},
			],
			machine: {
				capabilities: { agents: true, agentSetup: true, modelRefresh: true, openElsewhere: true },
			},
			policy: { workspaceRoots: [], allowFreeModels: false },
		}
	);
	await fake.hello();
	return fake;
}

test.describe("an agent's settings and a session open in a terminal", () => {
	let fake: FakeMachine | null = null;

	test.afterEach(async ({ page }) => {
		fake?.close();
		fake = null;
		await page.close().catch(() => {});
	});

	test("are changed on the Computers page, and a send asks before it forces", async ({
		page,
		db,
		session,
	}) => {
		const sub = `e2e-${randomUUID()}`;
		await seedUser(db, session.sessionId, sub);
		const name = `setup-${randomUUID().slice(0, 6)}`;
		fake = await connectFakeMachine(sub, name);
		const machine = fake;

		await page.goto(`${E2E_APP_BASE}/code`);
		await openComputers(page);
		await expect(sidebarComputer(page, name)).toBeVisible({ timeout: 15_000 });
		await page.getByRole("button", { name: "Confirm this computer" }).click();
		await page.getByRole("button", { name: "Add a workspace to this computer" }).click();
		await page.getByLabel("Directory on the computer").fill("/repo");
		await page.getByLabel("Title (optional)").fill("repo");
		await page.getByRole("dialog").getByRole("button", { name: "Add workspace" }).click();
		await expect(page.getByRole("dialog")).toHaveCount(0);

		await page.goto(`${E2E_APP_BASE}/code`);
		const block = page.getByTestId("computer-agents-block");
		await block.locator("button[aria-expanded]").first().click();
		const agent = block.getByTestId("computer-agent");
		await expect(agent).toContainText("Uses Cerea's settings");
		await agent.getByRole("button", { name: "Add Cerea's tools" }).click();
		await expect(agent).toContainText("Cerea's tools added");

		await agent.getByRole("button", { name: "Actions for opencode" }).click();
		await page.getByRole("menuitem", { name: "Use my own settings" }).click();
		await expect(page.getByRole("dialog")).toContainText("without asking you");
		await page.getByRole("dialog").getByRole("button", { name: "Use my own settings" }).click();
		await expect(agent).toContainText("Uses your own settings");

		// The model list is read again from the agent's menu, and when a session's opens.
		const reads = (refresh: boolean) =>
			machine.opLog.filter(
				(e) => e.op === "backend.models" && !!(e.args as { refresh?: boolean }).refresh === refresh
			).length;
		machine.model.models = [
			...machine.model.models,
			{ id: "pystino/new", label: "Brand New", providerId: "pystino" },
		];
		await agent.getByRole("button", { name: "Actions for opencode" }).click();
		await page.getByRole("menuitem", { name: "Refresh models" }).click();
		await expect(agent).toContainText("Up to date: 1 model.");
		expect(reads(true)).toBe(1);

		await page.getByRole("button", { name: "New session in repo" }).click();
		await page.getByRole("button", { name: "Start session" }).click();
		await expect(page.getByRole("dialog")).toHaveCount(0);

		// The first opening shows what the page read with the session; a later one, what is new.
		const picker = page.getByRole("button", { name: /^Model/ });
		await picker.click();
		await expect(page.getByText("Brand New")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByText("Brand New")).toHaveCount(0);
		machine.model.models = [
			...machine.model.models,
			{ id: "pystino/newer", label: "Even Newer", providerId: "pystino" },
		];
		await picker.click();
		await expect(page.getByText("Even Newer")).toBeVisible();
		await page.keyboard.press("Escape");

		machine.onOp<{ force?: boolean }>("session.prompt", (args) => {
			if (args.force) return {};
			throw new OpError("open_elsewhere", "busy elsewhere", { force: true, agent: "opencode" });
		});
		const box = page.getByRole("combobox");
		await box.fill("carry on");
		await page.getByRole("button", { name: "Send message" }).click();
		const ask = page.getByTestId("open-elsewhere");
		await expect(ask).toContainText("This session may be open in a terminal");
		await ask.getByRole("button", { name: "Cancel" }).click();
		await expect(box).toHaveValue("carry on");
		const prompts = () =>
			machine.opLog
				.filter((e) => e.op === "session.prompt")
				.map((e) => (e.args as { force?: boolean }).force === true);
		expect(prompts()).toEqual([false]);

		await page.getByRole("button", { name: "Send message" }).click();
		await ask.getByRole("button", { name: "Continue here" }).click();
		await expect(box).toHaveValue("");
		await expect.poll(prompts).toEqual([false, false, true]);

		// A session the computer will not open says why in the transcript's place.
		machine.onOp("session.sync", () => {
			throw new OpError("open_elsewhere", "locked", { force: false, agent: "vibe" });
		});
		await page.reload();
		const locked = page.getByTestId("session-locked");
		await expect(locked).toHaveText(
			"This session is open in a terminal. Close it there, then try again."
		);
		machine.onOp("session.sync", () => ({
			kind: "snapshot",
			transcript: { messages: [], permissions: [], status: "idle", usage: null, todos: [] },
			epoch: machine.model.epoch,
			seq: 0,
		}));
		await page.getByRole("button", { name: "Retry" }).click();
		await expect(locked).toHaveCount(0);
	});
});
