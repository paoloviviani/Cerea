/**
 * The user's own agents (ADR 0180 step 3): sessions begun in a terminal are listed and carried on
 * in Cerea and back, each agent on the user's own settings and model, and Cerea's tools reach an
 * agent in a terminal. The real app, galopin, opencode, goose and Vibe; only the model is mocked.
 *
 * Skipped unless all three agents are on the box, as code-several-agents.spec.ts.
 */
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
	test,
	expect,
	E2E_APP_BASE,
	MOCK_OPENAI_BASE_URL,
	openComputers,
	sidebarComputer,
} from "./fixtures";
import {
	opencodeAvailable,
	seedUser,
	startMachine,
	type Machine,
	type Terminal,
} from "./machineHarness";

const GOOSE = process.env.GALOPIN_GOOSE_BIN;
const VIBE_ACP = process.env.GALOPIN_VIBE_BIN;
const OWN_MODEL = "own-model";
const ENGINES = ["opencode", "goose", "vibe"] as const;
type Engine = (typeof ENGINES)[number];
const NAMES = { opencode: "opencode", goose: "goose", vibe: "Vibe" };

function write(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

const settingsOf = (home: string) => ({
	opencode: join(home, ".config/opencode/opencode.json"),
	goose: join(home, ".config/goose/config.yaml"),
	vibe: join(home, ".vibe/config.toml"),
});

/** The user's own installs and settings, as they would be without Cerea. */
function setUpOwnAgents({ home, env }: Terminal) {
	const bin = join(home, ".local/bin");
	mkdirSync(bin, { recursive: true });
	symlinkSync(GOOSE as string, join(bin, "goose"));
	for (const name of ["vibe", "vibe-acp"]) {
		symlinkSync(join(dirname(VIBE_ACP as string), name), join(bin, name));
	}
	delete env.GALOPIN_GOOSE_BIN;
	delete env.GALOPIN_VIBE_BIN;
	env.PATH = `${bin}:${env.PATH}`;
	const settings = settingsOf(home);
	write(
		settings.opencode,
		JSON.stringify({
			model: `mine/${OWN_MODEL}`,
			autoupdate: false,
			provider: {
				mine: {
					npm: "@ai-sdk/openai-compatible",
					options: { baseURL: MOCK_OPENAI_BASE_URL, apiKey: "own" },
					models: { [OWN_MODEL]: { name: "Own model" } },
				},
			},
		})
	);
	write(
		settings.goose,
		`# mine\nGOOSE_PROVIDER: mine\nGOOSE_MODEL: ${OWN_MODEL}\nGOOSE_MODE: auto\nGOOSE_DISABLE_KEYRING: true\nGOOSE_TELEMETRY_ENABLED: false\n`
	);
	write(
		join(home, ".config/goose/custom_providers/mine.json"),
		JSON.stringify({
			name: "mine",
			engine: "openai",
			display_name: "Mine",
			description: "Mine",
			base_url: `${MOCK_OPENAI_BASE_URL}/chat/completions`,
			models: [{ name: OWN_MODEL, context_limit: 100_000 }],
			supports_streaming: true,
			requires_auth: false,
		})
	);
	write(
		settings.vibe,
		`# mine
active_model = "${OWN_MODEL}"
enable_telemetry = false
enable_update_checks = false
enable_auto_update = false
enable_connectors = false
enable_model_catalog = false

[[providers]]
name = "mine"
api_base = "${MOCK_OPENAI_BASE_URL}"
api_style = "openai"
extra_headers = { Authorization = "Bearer own" }

[[models]]
name = "${OWN_MODEL}"
provider = "mine"
alias = "${OWN_MODEL}"
max_context_length = 100000
`
	);
}

const COMMANDS: Record<Engine, { start: string[]; goOn: string[] }> = {
	opencode: {
		start: ["opencode", "run", "--standalone"],
		goOn: ["opencode", "run", "--standalone", "--continue"],
	},
	goose: { start: ["goose", "run", "-t"], goOn: ["goose", "run", "--resume", "-t"] },
	vibe: { start: ["vibe", "-p"], goOn: ["vibe", "--continue", "-p"] },
};

async function inTerminal({ env, workspace }: Terminal, command: string[], text: string) {
	const child = promisify(execFile)(command[0], [...command.slice(1), text], {
		cwd: workspace,
		env,
		timeout: 60_000,
	});
	child.child.stdin?.end();
	return child;
}

test.describe("the user's own agents", () => {
	test.skip(!(opencodeAvailable() && GOOSE && VIBE_ACP), "needs opencode, goose and Vibe");
	test.describe.configure({ timeout: 300_000 });

	let machine: Machine | null = null;
	// eslint-disable-next-line no-empty-pattern
	test.afterEach(async ({}, testInfo) => {
		if (machine && testInfo.status !== testInfo.expectedStatus) {
			writeFileSync(testInfo.outputPath("galopin.log"), machine.logs());
		}
		await machine?.stop();
		machine = null;
	});

	test("carry terminal sessions on in Cerea and back, and get Cerea's tools", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const sub = `e2e-${randomUUID()}`;
		await seedUser(db, session.sessionId, sub);
		await mockOpenAI.setDefaultScenario({
			content: ["Hello from the model."],
			finishReason: "stop",
			usage: { prompt_tokens: 100, completion_tokens: 10 }, // Vibe refuses a reply without it
		});
		machine = await startMachine({
			sub,
			engine: "all",
			policy: { allowEngineProviders: true },
			before: async (terminal) => {
				setUpOwnAgents(terminal);
				for (const engine of ENGINES) {
					await inTerminal(terminal, COMMANDS[engine].start, `first ${engine} words`);
				}
			},
		});
		const { terminal } = machine;

		await page.goto(`${E2E_APP_BASE}/code`);
		await openComputers(page);
		await expect(sidebarComputer(page, machine.name)).toBeVisible({ timeout: 60_000 });
		await page.getByRole("button", { name: "Confirm this computer" }).click();
		await page.getByRole("button", { name: "Add a workspace to this computer" }).click();
		await page.getByLabel("Directory on the computer").fill(machine.workspace);
		await page.getByRole("dialog").getByRole("button", { name: "Add workspace" }).click();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		const workspace = page.url();

		// The agent of the pairing keeps Cerea's settings until the user says otherwise.
		await page.goto(`${E2E_APP_BASE}/code`);
		const block = page.getByTestId("computer-agents-block").first();
		await block.locator("button[aria-expanded]").first().click();
		const agent = (engine: Engine) =>
			block.getByTestId("computer-agent").filter({ hasText: NAMES[engine] });
		for (const engine of ["goose", "vibe"] as const) {
			await expect(agent(engine)).toContainText("Uses your own settings", { timeout: 90_000 });
		}
		await expect(agent("opencode")).toContainText("Uses Cerea's settings");
		await agent("opencode").getByRole("button", { name: "Actions for opencode" }).click();
		await page.getByRole("menuitem", { name: "Use my own settings" }).click();
		await page.getByRole("dialog").getByRole("button", { name: "Use my own settings" }).click();
		await expect(agent("opencode")).toContainText("Uses your own settings", { timeout: 60_000 });

		// Each terminal session: listed, read, carried on with the user's own model.
		const list = page.getByRole("region", { name: "Sessions" });
		const chat = page.getByLabel("Chat messages");
		for (const engine of ENGINES) {
			await page.goto(workspace);
			const rows = list.getByRole("link");
			await expect(rows).toHaveCount(3, { timeout: 60_000 });
			const first = chat.getByText(`first ${engine} words`).first();
			for (const href of await rows.evaluateAll((all) =>
				all.map((a) => (a as HTMLAnchorElement).href)
			)) {
				await page.goto(href);
				await expect(chat.getByText("Hello from the model.").first()).toBeVisible({
					timeout: 60_000,
				});
				if (await first.isVisible()) break;
			}
			await expect(first).toBeVisible();
			await page.getByRole("combobox").fill(`second ${engine} words`);
			await page.getByRole("button", { name: "Send message" }).click({ timeout: 60_000 });
			const go = page.getByRole("button", { name: "Continue here" });
			let confirmed = false;
			const answers = chat.getByText("Hello from the model.");
			await expect
				.poll(
					async () => {
						// Written to a moment ago: goose's is asked about.
						if (!confirmed && (await go.isVisible())) {
							confirmed = true;
							await go.click();
						}
						return answers.count();
					},
					{ timeout: 60_000 }
				)
				.toBeGreaterThanOrEqual(2);
			const asked = (await mockOpenAI.requests()).filter((r) =>
				JSON.stringify(r.body).includes(`second ${engine} words`)
			);
			expect(asked.length).toBeGreaterThan(0);
			for (const r of asked) expect(r.body.model).toBe(OWN_MODEL);
			expect(JSON.stringify(asked[0].body)).toContain(`first ${engine} words`);
		}

		// Cerea's tools, in each agent's own settings with the rest left alone.
		await page.goto(`${E2E_APP_BASE}/code`);
		for (const engine of ENGINES) {
			await agent(engine).getByRole("button", { name: "Add Cerea's tools" }).click();
			await expect(agent(engine)).toContainText("Cerea's tools added", { timeout: 30_000 });
			const text = readFileSync(settingsOf(terminal.home)[engine], "utf8");
			expect(text).toContain("tools-mcp");
			expect(text).toContain(OWN_MODEL);
		}

		// Back in the terminal: what was said in Cerea is there, and a new session has the tools.
		const bodies = async (words: string) =>
			JSON.stringify(
				(await mockOpenAI.requests())
					.map((r) => r.body)
					.filter((body) => JSON.stringify(body).includes(words))
			);
		for (const engine of ENGINES) {
			if (engine === "vibe") await page.waitForTimeout(70_000); // galopin lets the session go
			const { start, goOn } = COMMANDS[engine];
			await inTerminal(terminal, goOn, `third ${engine} words`);
			expect(await bodies(`third ${engine} words`)).toContain(`second ${engine} words`);
			// opencode keeps MCP tools behind a tool of its own (Go's TestUserTools… covers it).
			if (engine === "opencode") continue;
			await inTerminal(terminal, start, `fourth ${engine} words`);
			// Vibe names a server's tools as a group the model searches.
			const has = { goose: "cereaconnectors__show_user", vibe: "mcp_cerea" }[engine];
			expect((await bodies(`fourth ${engine} words`)).includes(has), engine).toBe(true);
		}
	});
});
