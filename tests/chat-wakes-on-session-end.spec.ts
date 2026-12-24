/**
 * A chat picks up when an agent session it started ends (ADR 0106, amendment 2026-12-12),
 * hermetic and end to end: a real chat turn calls `agent_start` on a `FakeMachine` (the app's
 * real machine link), the machine reports the session busy and then idle, and the server wakes
 * the chat with a real turn on the shared pipeline (`driveTurn`) on the user's background grant.
 * Only the model (the mock upstream, scripted per conversation) and the machine are stood in.
 *
 * The stack runs without a gateway preset, so no background grant is needed (`backgroundToken`
 * answers ok without a token); the grant's own paths are in `chatWake.spec.ts`. The debounce and
 * the runner's tick are scaled down by `CHAT_WAKE_DEBOUNCE_MS` / `CHAT_WAKE_TICK_MS` in
 * `playwright.config.ts` (test knobs, 2 s and 0.5 s here; production is 20 s and 10 s).
 */
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import type { Locator, Page } from "playwright/test";
import {
	test,
	expect,
	E2E_APP_BASE,
	E2E_APP_URL,
	MOCK_OIDC_ISSUER,
	openComputers,
	sidebarComputer,
} from "./fixtures";
import type { MockOpenAIControl } from "./fixtures";
import type { ScenarioSelector } from "./mock-openai";
import { seedUser } from "./machineHarness";
import { FakeMachine } from "./fake-machine";

/** The header the woken turn starts with (`wakeHeader` in code/chatWake.ts). */
const WOKEN = /\[Agent session "[^"]+" on [^\]]+ (finished|failed)\]/;

async function connectFakeMachine(sub: string, name: string): Promise<FakeMachine> {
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
		{ policy: { workspaceRoots: [], allowFreeModels: false } }
	);
	await fake.hello();
	return fake;
}

/** What each finished wake did, oldest first. */
async function wakeResults(
	db: Parameters<typeof seedUser>[0],
	conversationId: string
): Promise<unknown[]> {
	const rows = await db
		.collection("chatWakes")
		.find({ conversationId: new ObjectId(conversationId), state: "done" })
		.sort({ createdAt: 1 })
		.toArray();
	return rows.map((r) => r.result);
}

const call = (name: string, args: Record<string, unknown>) => ({
	id: `call_${randomUUID().slice(0, 8)}`,
	name,
	arguments: JSON.stringify(args),
});

test.describe("chat picks up when an agent session ends", () => {
	test.describe.configure({ timeout: 120_000 });

	let fake: FakeMachine | null = null;
	test.afterEach(() => {
		fake?.close();
		fake = null;
	});

	/** A paired fake machine with one workspace, the user's policy set, and a fresh conversation. */
	async function setup(
		page: Page,
		db: Parameters<typeof seedUser>[0],
		sessionId: string,
		policy: "always-allow" | "manual"
	) {
		const sub = `e2e-${randomUUID()}`;
		const userId = await seedUser(db, sessionId, sub);
		await db.collection("settings").updateOne({ userId }, { $set: { toolApprovalPolicy: policy } });
		const name = `wake-box-${randomUUID().slice(0, 6)}`;
		fake = await connectFakeMachine(sub, name);

		await page.goto(`${E2E_APP_BASE}/code`);
		await openComputers(page);
		await expect(sidebarComputer(page, name)).toBeVisible({ timeout: 15_000 });
		await page.getByRole("button", { name: "Confirm this computer" }).click();
		await page.getByRole("button", { name: "Add a workspace to this computer" }).click();
		await page.getByLabel("Directory on the computer").fill("/repo");
		await page.getByLabel("Title (optional)").fill("repo");
		await page.getByRole("dialog").getByRole("button", { name: "Add workspace" }).click();
		await expect(
			page.getByRole("button", { name: "Start a session in this workspace" })
		).toBeVisible({ timeout: 15_000 });

		const device = await db.collection("codeDevices").findOne({ name });
		if (!device) throw new Error("the machine did not pair");
		const deviceId = String(device._id);
		const workspaceId = fake.model.workspaces[0]?.id;
		if (!workspaceId) throw new Error("the workspace is not on the machine");

		const res = await page.request.post(`${E2E_APP_URL}/conversation`, {
			headers: { origin: E2E_APP_URL, "content-type": "application/json" },
			data: { model: "test-org/test-model" },
		});
		expect(res.ok(), await res.text()).toBe(true);
		const conversationId = ((await res.json()) as { conversationId: string }).conversationId;
		return { name, deviceId, workspaceId, conversationId };
	}

	/** The user's side of the chat (no role attribute on it): what the woken turn's header reads as. */
	const userMessages = (page: Page) => page.getByText(/^\[Agent session "/);
	const assistant = (page: Page) => page.locator('[data-message-role="assistant"]');

	/** One user turn: the scripted model makes one tool call, then answers. */
	async function say(
		page: Page,
		mock: MockOpenAIControl,
		conversationId: string,
		tool: { name: string; args: Record<string, unknown> },
		answer: string,
		text: string
	) {
		await mock.setScenario(conversationId, {
			toolCalls: [call(tool.name, tool.args)],
			content: answer.split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
		} satisfies ScenarioSelector);
		await page.getByPlaceholder("Ask anything").fill(text);
		await page.getByRole("button", { name: "Send message" }).click();
	}

	const showDetails = (card: Locator, toolName: string) =>
		expect(async () => {
			const show = card.getByRole("button", { name: "Show details" });
			if (await show.isVisible()) await show.click();
			await expect(card.getByText(`wants to call ${toolName}`)).toBeVisible({ timeout: 2_000 });
		}).toPass({ timeout: 20_000 });

	/** The machine's session works, then ends: the events galopin sends, and the state it reports. */
	function work(sessionId: string) {
		if (!fake) throw new Error("no machine");
		const session = fake.model.sessions.find((s) => s.id === sessionId);
		if (!session) throw new Error("no such session on the machine");
		session.status = "busy";
		fake.pushEvent(sessionId, { kind: "status", status: "busy" });
	}
	function finish(sessionId: string) {
		if (!fake) throw new Error("no machine");
		const session = fake.model.sessions.find((s) => s.id === sessionId);
		if (!session) throw new Error("no such session on the machine");
		session.status = "idle";
		fake.pushEvent(sessionId, { kind: "status", status: "idle" });
	}

	/** The sessionId `agent_start` created on the machine. */
	async function startedSession(): Promise<string> {
		await expect.poll(() => fake?.model.sessions.length, { timeout: 30_000 }).toBe(1);
		const id = fake?.model.sessions[0]?.id;
		if (!id) throw new Error("no session started");
		return id;
	}

	test("a session that finishes wakes the chat: a real turn reads it and answers, unread", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const { deviceId, conversationId } = await setup(page, db, session.sessionId, "always-allow");
		const workspaceId = fake?.model.workspaces[0]?.id ?? "";

		await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
		await say(
			page,
			mockOpenAI,
			conversationId,
			{
				name: "agent_start",
				args: { prompt: "Add a changelog entry", title: "Changelog run", deviceId, workspaceId },
			},
			"Started the changelog run.",
			"Start an agent on the changelog"
		);
		await expect(assistant(page).last()).toContainText("Started the changelog run.", {
			timeout: 60_000,
		});
		const agent = await startedSession();
		// The chat is remembered as the one that started it.
		await expect
			.poll(async () => db.collection("agentSessionChats").countDocuments({ sessionId: agent }))
			.toBe(1);

		// The woken turn: the model reads the session with agent_read, then answers.
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [call("agent_read", { deviceId, sessionId: agent })],
			content: "The agent finished the changelog entry.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
		} satisfies ScenarioSelector);

		work(agent);
		finish(agent);

		// Within the debounce window the server runs the turn; the chat is then opened.
		await expect.poll(() => wakeResults(db, conversationId), { timeout: 30_000 }).toEqual(["turn"]);
		// The chat stayed open the whole time: no reload, the woken turn appears by itself,
		// its header and the model's reply, and the chat is not left marked unread.
		await expect(userMessages(page).last()).toContainText(WOKEN, { timeout: 30_000 });
		await expect(userMessages(page).last()).toContainText("Changelog run");
		await expect(assistant(page).last()).toContainText("The agent finished the changelog entry.", {
			timeout: 30_000,
		});
		await expect
			.poll(async () => (await db.collection("conversations").findOne({}))?.scheduledUnread, {
				timeout: 15_000,
			})
			.toBeFalsy();

		// The woken turn ran on the real pipeline and handed the model the session's own read.
		const requests = (await mockOpenAI.requests()).filter(
			(r) => r.path === "/v1/chat/completions" && r.conversationId === conversationId
		);
		const lastRequest = requests.at(-1);
		expect(JSON.stringify(lastRequest?.body)).toContain("[Result of agent_read");
		expect(JSON.stringify(requests.at(-2)?.body)).toContain("Agent session");
	});

	test("a woken turn on manual approval parks a tool that needs it; Allow resumes the turn", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const { deviceId, conversationId } = await setup(page, db, session.sessionId, "manual");
		const workspaceId = fake?.model.workspaces[0]?.id ?? "";

		await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
		await say(
			page,
			mockOpenAI,
			conversationId,
			{
				name: "agent_start",
				args: { prompt: "Look at the repo", title: "Repo look", deviceId, workspaceId },
			},
			"Started it.",
			"Start an agent"
		);
		const first = assistant(page).last();
		await expect(first.getByRole("button", { name: "Allow once" })).toBeVisible({
			timeout: 60_000,
		});
		await showDetails(first, "agent_start");
		await first.getByRole("button", { name: "Allow once" }).click();
		await expect(first).toContainText("Started it.", { timeout: 60_000 });
		const agent = await startedSession();

		// The woken turn calls a tool that needs approval (agent_send), then answers.
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [call("agent_send", { deviceId, sessionId: agent, prompt: "Now add tests" })],
			content: "Told it to add tests.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
		} satisfies ScenarioSelector);

		work(agent);
		finish(agent);

		// The wake's turn is parked on a card; nothing was sent to the machine before the click.
		await expect
			.poll(
				async () =>
					db
						.collection("mcpElicitations")
						.countDocuments({ conversationId: new ObjectId(conversationId), status: "pending" }),
				{ timeout: 30_000 }
			)
			.toBe(1);
		// Still open, no reload: the woken turn and its approval card show up by themselves.
		await expect(userMessages(page).last()).toContainText(WOKEN, { timeout: 30_000 });
		const woken = assistant(page).last();
		await expect(woken.getByRole("button", { name: "Allow once" })).toBeVisible({
			timeout: 60_000,
		});
		await showDetails(woken, "agent_send");
		expect(fake?.opLog.filter((o) => o.op === "session.prompt")).toHaveLength(1);

		// The click resumes the turn: the prompt goes out and the model answers.
		await woken.getByRole("button", { name: "Allow once" }).click();
		await expect(woken).toContainText("Told it to add tests.", { timeout: 60_000 });
		expect(fake?.opLog.filter((o) => o.op === "session.prompt")).toHaveLength(2);
	});

	test("an approval open on the session is not an end; the end after the answer wakes the chat", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const { deviceId, conversationId } = await setup(page, db, session.sessionId, "always-allow");
		const workspaceId = fake?.model.workspaces[0]?.id ?? "";

		await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
		await say(
			page,
			mockOpenAI,
			conversationId,
			{
				name: "agent_start",
				args: { prompt: "Run the tests", title: "Test run", deviceId, workspaceId },
			},
			"Started the tests.",
			"Run the tests with an agent"
		);
		await expect(assistant(page).last()).toContainText("Started the tests.", { timeout: 60_000 });
		const agent = await startedSession();

		await mockOpenAI.setScenario(conversationId, {
			content: "The tests are done.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
		} satisfies ScenarioSelector);

		// The session asks for an approval and goes quiet: it is waiting for the user, not finished.
		const askId = `perm-${randomUUID().slice(0, 8)}`;
		work(agent);
		fake?.pushEvent(agent, {
			kind: "permission.asked",
			request: {
				id: askId,
				sessionId: agent,
				tool: "bash",
				title: "run tests",
				patterns: [],
				metadata: {},
				always: [],
			},
		});
		finish(agent);
		// Well past the debounce and several ticks: nothing was queued, the chat got nothing.
		await page.waitForTimeout(4_000);
		expect(
			await db
				.collection("chatWakes")
				.find({ conversationId: new ObjectId(conversationId) })
				.toArray()
		).toEqual([]);
		await page.reload();
		await expect(userMessages(page)).toHaveCount(0);

		// The user answers on the machine; the end that follows is the one that wakes the chat.
		fake?.pushEvent(agent, {
			kind: "permission.replied",
			requestId: askId,
			decision: "once",
			by: "user",
		});
		work(agent);
		finish(agent);
		await expect.poll(() => wakeResults(db, conversationId), { timeout: 30_000 }).toEqual(["turn"]);
		await expect(userMessages(page).last()).toContainText(WOKEN, { timeout: 30_000 });
		await expect(assistant(page).last()).toContainText("The tests are done.", { timeout: 30_000 });
	});
});
