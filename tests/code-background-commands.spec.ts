/**
 * An agent leaves a command running in the background: the session, and the chat that started it,
 * count it as work until it ends. Against a real `galopin` and a real `opencode serve`; only the
 * models and the IdP are mocked. The command waits for a file, so the test says when it ends.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ObjectId } from "mongodb";
import superjson from "superjson";
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, E2E_APP_URL } from "./fixtures";
import type { ScenarioScript } from "./mock-openai";
import { opencodeAvailable, seedUser, startMachine, type Machine } from "./machineHarness";

/** How opencode tells its model that a background command ended, as it stands in a JSON body. */
const COMMAND_ENDED = '<background-result kind=\\"shell\\" id=';

test.describe("background commands count as work: real machine", () => {
	test.skip(!opencodeAvailable(), "needs the opencode binary on PATH");
	test.describe.configure({ timeout: 300_000 });

	let machine: Machine | null = null;
	// eslint-disable-next-line no-empty-pattern
	test.afterEach(async ({}, testInfo) => {
		if (machine && testInfo.status !== testInfo.expectedStatus) {
			await testInfo.attach("galopin.log", { body: machine.logs(), contentType: "text/plain" });
		}
		await machine?.stop();
		machine = null;
	});

	const assistant = (page: Page) => page.locator('[data-message-role="assistant"]');
	const woken = (page: Page) => page.getByText(/^\[Agent session "/);

	test("the chat waits for a build, and not for a server left running", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const sub = `e2e-${randomUUID()}`;
		const userId = await seedUser(db, session.sessionId, sub);
		await db
			.collection("settings")
			.updateOne({ userId }, { $set: { toolApprovalPolicy: "always-allow" } });

		// -- A computer, whose new sessions run commands without asking (sessionStartStep below). --
		const started = await startMachine({ sub });
		machine = started;
		await page.goto(`${E2E_APP_BASE}/code`);
		const headers = { origin: new URL(E2E_APP_URL).origin, "content-type": "application/json" };
		const api = async <T>(method: string, path: string, data?: unknown): Promise<T> => {
			const res = await page.request.fetch(`${E2E_APP_URL}/api/v2/code/${path}`, {
				method,
				headers,
				...(data === undefined ? {} : { data: JSON.stringify(data) }),
			});
			const text = await res.text();
			expect(res.ok(), text).toBe(true);
			return superjson.parse<T>(text);
		};
		await expect
			.poll(() => db.collection("codeDevices").findOne({ name: started.name }), { timeout: 90_000 })
			.not.toBeNull();
		const deviceId = String(
			(await db.collection("codeDevices").findOne({ name: started.name }))?._id
		);
		await page.request.patch(`${E2E_APP_URL}/api/v2/code/devices?id=${deviceId}`, {
			headers,
			data: JSON.stringify({ action: "confirm" }),
		});
		const { workspace } = await api<{ workspace: { id: string } }>(
			"POST",
			`v1/workspaces?device=${deviceId}`,
			{ path: started.workspace, title: "repo" }
		);
		const settings = await page.request.put(`${E2E_APP_URL}/api/v2/code/auto-approval/settings`, {
			headers,
			data: {
				enabled: false,
				decisionModelId: null,
				threshold: 0.85,
				instructions: "",
				sessionStartStep: "allow",
			},
		});
		expect(settings.ok(), await settings.text()).toBe(true);

		const words = (text: string) => text.split(/(?<= )/);
		/** The machine's model: it leaves one command in the background, and answers when it ends. */
		const agentRuns = (command: string, persistent: boolean): ScenarioScript => ({
			routes: [{ contains: COMMAND_ENDED, scenario: { content: words("The build is done.") } }],
			toolCalls: [
				{
					id: `call_${randomUUID().slice(0, 8)}`,
					name: "shell",
					arguments: JSON.stringify({
						command,
						description: "run it",
						background: true,
						...(persistent ? { persistent: true } : {}),
					}),
				},
			],
			content: words("It runs in the background."),
			chunkDelayMs: 10,
			finishReason: "stop",
		});
		/** A new chat whose model starts one agent session; returns the chat and the session. */
		const chatStarts = async (title: string) => {
			const res = await page.request.post(`${E2E_APP_URL}/conversation`, {
				headers,
				data: { model: "test-org/test-model" },
			});
			expect(res.ok(), await res.text()).toBe(true);
			const chat = ((await res.json()) as { conversationId: string }).conversationId;
			await mockOpenAI.setScenario(chat, {
				toolCalls: [
					{
						id: `call_${randomUUID().slice(0, 8)}`,
						name: "agent_start",
						arguments: JSON.stringify({
							prompt: `Do it: ${title}`,
							title,
							deviceId,
							workspaceId: workspace.id,
						}),
					},
				],
				content: words("Started it."),
				chunkDelayMs: 10,
				finishReason: "stop",
			});
			await page.goto(`${E2E_APP_BASE}/conversation/${chat}`);
			await page.getByPlaceholder("Ask anything").fill(title);
			await page.getByRole("button", { name: "Send message" }).click();
			await expect(assistant(page).last()).toContainText("Started it.", { timeout: 60_000 });
			// What the chat says once it is picked up: no tool this time.
			await mockOpenAI.setScenario(chat, {
				content: words("The agent is done."),
				chunkDelayMs: 10,
				finishReason: "stop",
			});
			const row = await db
				.collection("agentSessionChats")
				.findOne({ conversationId: new ObjectId(chat) });
			return { chat, agent: String(row?.sessionId) };
		};
		interface Agent {
			id: string;
			state: string;
			background?: { running: number; persistent: number };
		}
		const background = async (id: string) => {
			const { agents } = await api<{ agents: Agent[] }>("GET", `v1/agents?device=${deviceId}`);
			const agent = agents.find((a) => a.id === id);
			return agent?.state === "running" ? "turn" : agent?.background;
		};
		const wakes = (chat: string) =>
			db.collection("chatWakes").countDocuments({ conversationId: new ObjectId(chat) });

		// ===== A build: the turn ends, the command goes on. =====
		await mockOpenAI.setDefaultScenario(
			agentRuns("until [ -f built ]; do sleep 0.2; done; echo all-good", false)
		);
		const build = await chatStarts("Build it");
		await expect
			.poll(() => background(build.agent), { timeout: 60_000 })
			.toEqual({ running: 1, persistent: 0 });

		// Working on the session's card and on the chat's row.
		await expect(page.getByTestId("agent-session-state").last()).toHaveText("Working", {
			timeout: 30_000,
		});
		await expect(page.getByTestId("session-mark").first()).toHaveText(/Working/);
		// Well past the debounce and several ticks: the chat was not told that it finished.
		await page.waitForTimeout(5_000);
		expect(await wakes(build.chat)).toBe(0);
		await expect(page.getByTestId("agent-session-state").last()).toHaveText("Working");
		if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "chat.png") });

		// The session itself says what is still running.
		const sessionUrl = `${E2E_APP_BASE}/code?device=${deviceId}&ws=${workspace.id}&agent=`;
		await page.goto(sessionUrl + build.agent);
		await expect(page.getByText("A command is still running in the background.")).toBeVisible({
			timeout: 30_000,
		});
		if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "running.png") });

		// ===== It ends: the line goes, the transcript says how, the agent answers, the chat is told. =====
		writeFileSync(join(started.workspace, "built"), "");
		await expect(page.getByText("Command finished")).toBeVisible({ timeout: 30_000 });
		await expect(page.getByText("The build is done.")).toBeVisible({ timeout: 30_000 });
		await expect(page.getByText("A command is still running in the background.")).toHaveCount(0);
		if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "ended.png") });
		await page.goto(`${E2E_APP_BASE}/conversation/${build.chat}`);
		await expect(woken(page)).toHaveCount(1, { timeout: 30_000 });
		await expect(woken(page)).toContainText("finished]");
		await expect(woken(page)).not.toContainText("still running");
		await expect(assistant(page).last()).toContainText("The agent is done.", { timeout: 30_000 });
		await expect(page.getByTestId("agent-session-state").last()).not.toHaveText("Working");

		// ===== A server left running on purpose: the chat is told at once, and told that it runs. =====
		await mockOpenAI.setDefaultScenario(agentRuns("sleep 600", true));
		const server = await chatStarts("Serve it");
		await expect(woken(page)).toContainText(
			"1 command it started is still running in the background.",
			{ timeout: 60_000 }
		);
		expect(await background(server.agent)).toEqual({ running: 0, persistent: 1 });
		await page.goto(sessionUrl + server.agent);
		await expect(page.getByTestId("background-left")).toHaveText("1 command was left running.", {
			timeout: 30_000,
		});
		if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "left.png") });
	});
});
