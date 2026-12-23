/**
 * Background tasks (ADR 0143), hermetic and end to end: a real chat turn calls `task_start`, the
 * turn ends, the sub-agent works on the server against the mock upstream, and when it ends the
 * chat is woken through the real conversation route, reads it with `task_read` and answers. Only
 * the model (the mock upstream, scripted per conversation) is stood in.
 *
 * The task's own requests are told apart from the chat's by the sub-agent's system prompt, which
 * only the task runner sends (`routes`). The debounce and the runner's ticks are scaled down by
 * the test knobs in `playwright.config.ts`.
 */
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, E2E_APP_URL } from "./fixtures";
import type { MockOpenAIControl } from "./fixtures";
import type { ScenarioSelector } from "./mock-openai";
import { seedUser } from "./machineHarness";

/** The words only the task runner's system prompt carries. */
const TASK_PROMPT = "You are a sub-agent working in the background";

const call = (name: string, args: Record<string, unknown>) => ({
	id: `call_${randomUUID().slice(0, 8)}`,
	name,
	arguments: JSON.stringify(args),
});

const assistant = (page: Page) => page.locator('[data-message-role="assistant"]');

test.describe("background tasks", () => {
	test.describe.configure({ timeout: 120_000 });

	async function setup(page: Page, db: Parameters<typeof seedUser>[0], sessionId: string) {
		const sub = `e2e-${randomUUID()}`;
		const userId = await seedUser(db, sessionId, sub);
		const res = await page.request.post(`${E2E_APP_URL}/conversation`, {
			headers: { origin: E2E_APP_URL, "content-type": "application/json" },
			data: { model: "test-org/test-model" },
		});
		expect(res.ok(), await res.text()).toBe(true);
		const conversationId = ((await res.json()) as { conversationId: string }).conversationId;
		return { userId, conversationId };
	}

	/** One user turn: the scripted model calls a tool, then answers. The task's own calls answer `taskAnswer`. */
	async function say(
		page: Page,
		mock: MockOpenAIControl,
		conversationId: string,
		tool: { name: string; args: Record<string, unknown> },
		answer: string,
		text: string,
		task: { answer: string; delayMs: number }
	) {
		await mock.setScenario(conversationId, {
			toolCalls: [call(tool.name, tool.args)],
			content: answer.split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
			routes: [
				{
					contains: TASK_PROMPT,
					scenario: { nonStreamContent: task.answer, nonStreamDelayMs: task.delayMs },
				},
			],
		} satisfies ScenarioSelector);
		await page.getByPlaceholder("Ask anything").fill(text);
		await page.getByRole("button", { name: "Send message" }).click();
	}

	const taskRow = (db: Parameters<typeof seedUser>[0], conversationId: string) =>
		db.collection("backgroundTasks").findOne({ conversationId: new ObjectId(conversationId) });

	test("a task starts and the turn ends; it finishes, the chat is woken and shows the result", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const { conversationId } = await setup(page, db, session.sessionId);
		await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
		await say(
			page,
			mockOpenAI,
			conversationId,
			{
				name: "task_start",
				args: { title: "Sky colour", task: "Find out what colour the sky is, with sources." },
			},
			"I started the research; it runs on its own.",
			"Research the colour of the sky in the background, starting from https://example.test/sky",
			{ answer: "The sky is blue (https://example.org/sky).", delayMs: 3_000 }
		);
		// The turn ends while the task is still working.
		await expect(assistant(page).last()).toContainText("I started the research", {
			timeout: 60_000,
		});
		await expect.poll(async () => (await taskRow(db, conversationId))?.state).toBe("running");
		const id = String((await taskRow(db, conversationId))?._id);

		// The woken turn: the model reads the task with task_read, then answers.
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [call("task_read", { task_id: id })],
			content: "The research is done: the sky is blue.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
		} satisfies ScenarioSelector);

		await expect
			.poll(async () => (await taskRow(db, conversationId))?.state, { timeout: 30_000 })
			.toBe("done");
		const done = await taskRow(db, conversationId);
		expect(done?.result).toContain("The sky is blue");
		expect(done?.thread?.at(-1)).toMatchObject({ role: "assistant" });

		// Open in the page, no reload: the wake's header and the model's reply appear by themselves.
		await expect(page.getByText(/^\[Background task "Sky colour" finished\]/)).toBeVisible({
			timeout: 30_000,
		});
		await expect(assistant(page).last()).toContainText("The research is done: the sky is blue.", {
			timeout: 30_000,
		});
		const requests = (await mockOpenAI.requests()).filter(
			(r) => r.path === "/v1/chat/completions" && r.conversationId === conversationId
		);
		// The model was handed the task's own answer by task_read, as data.
		expect(JSON.stringify(requests.at(-1)?.body)).toContain(
			"The sky is blue (https://example.org/sky)."
		);
	});

	test("a task can be cancelled while it works; nothing wakes the chat", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const { conversationId } = await setup(page, db, session.sessionId);
		await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
		await say(
			page,
			mockOpenAI,
			conversationId,
			{
				name: "task_start",
				args: { title: "Slow read", task: "Read everything there is to read." },
			},
			"Started the slow read.",
			"Read everything at https://example.test/library in the background",
			{ answer: "Too late.", delayMs: 20_000 }
		);
		await expect(assistant(page).last()).toContainText("Started the slow read.", {
			timeout: 60_000,
		});
		await expect.poll(async () => (await taskRow(db, conversationId))?.state).toBe("running");
		const id = String((await taskRow(db, conversationId))?._id);

		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [call("task_cancel", { task_id: id })],
			content: "Cancelled the slow read.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
		} satisfies ScenarioSelector);
		await page.getByPlaceholder("Ask anything").fill("Cancel it");
		await page.getByRole("button", { name: "Send message" }).click();
		await expect(assistant(page).last()).toContainText("Cancelled the slow read.", {
			timeout: 60_000,
		});
		expect((await taskRow(db, conversationId))?.state).toBe("cancelled");
		// Well past the debounce and several ticks: the chat was not woken for a cancelled task.
		await page.waitForTimeout(4_000);
		expect(
			await db
				.collection("chatWakes")
				.countDocuments({ conversationId: new ObjectId(conversationId) })
		).toBe(0);
		expect((await taskRow(db, conversationId))?.state).toBe("cancelled");
	});

	test("a task whose run died is found interrupted and the chat is told", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const { userId, conversationId } = await setup(page, db, session.sessionId);
		await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
		const conv = await db
			.collection("conversations")
			.findOne({ _id: new ObjectId(conversationId) });
		const origin = String(conv?.messages?.at(-1)?.id ?? "");
		// A running task with no live run behind it: what a crash leaves (a restart finds it at start-up).
		const _id = new ObjectId();
		await db.collection("backgroundTasks").insertOne({
			_id,
			userId,
			conversationId: new ObjectId(conversationId),
			originMessageId: origin,
			title: "Long read",
			task: "Read it all.",
			tools: ["web_fetch"],
			budgets: { maxSteps: 25, maxTokens: 400000, timeoutMs: 480000 },
			state: "running",
			thread: [{ role: "user", content: "Read it all." }],
			runs: 1,
			runId: "dead-run",
			heartbeatAt: new Date(Date.now() - 60_000),
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [call("task_read", { task_id: String(_id) })],
			content: "The long read was interrupted before it had an answer.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
		} satisfies ScenarioSelector);
		await expect
			.poll(async () => (await db.collection("backgroundTasks").findOne({ _id }))?.state, {
				timeout: 30_000,
			})
			.toBe("interrupted");
		await expect(
			page.locator("p").filter({ hasText: /^\[Background task "Long read" was interrupted\]/ })
		).toBeVisible({
			timeout: 30_000,
		});
		await expect(assistant(page).last()).toContainText("was interrupted before it had an answer", {
			timeout: 30_000,
		});

		// The user says to carry on: the model resumes the task with task_send, on the same thread.
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [
				call("task_send", { task_id: String(_id), message: "Carry on from where you stopped." }),
			],
			content: "I asked it to carry on.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
			routes: [
				{
					contains: TASK_PROMPT,
					scenario: {
						nonStreamContent: "Finished the long read: it says A and B.",
						nonStreamDelayMs: 1_000,
					},
				},
			],
		} satisfies ScenarioSelector);
		await page
			.getByPlaceholder("Ask anything")
			.fill("Carry on with the long read at https://example.test/long");
		await page.getByRole("button", { name: "Send message" }).click();
		await expect(assistant(page).last()).toContainText("I asked it to carry on.", {
			timeout: 60_000,
		});
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [call("task_read", { task_id: String(_id) })],
			content: "The long read is finished.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
		} satisfies ScenarioSelector);
		await expect
			.poll(async () => (await db.collection("backgroundTasks").findOne({ _id }))?.state, {
				timeout: 30_000,
			})
			.toBe("done");
		const resumed = await db.collection("backgroundTasks").findOne({ _id });
		expect(resumed?.runs).toBe(2);
		expect(resumed?.result).toContain("says A and B");
		await expect(assistant(page).last()).toContainText("The long read is finished.", {
			timeout: 30_000,
		});
	});

	test("task_send continues a finished task with its earlier work", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const { conversationId } = await setup(page, db, session.sessionId);
		await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
		await say(
			page,
			mockOpenAI,
			conversationId,
			{
				name: "task_start",
				args: { title: "Sky colour", task: "Find out what colour the sky is." },
			},
			"Started the sky research.",
			"Research the sky colour at https://example.test/sky in the background",
			// Long enough that the turn ends, and the next scenario is set, while the task still works.
			{ answer: "The sky is blue (daytime).", delayMs: 3_000 }
		);
		await expect(assistant(page).last()).toContainText("Started the sky research.", {
			timeout: 60_000,
		});
		await expect.poll(async () => (await taskRow(db, conversationId))?.state).toBe("running");
		const id = String((await taskRow(db, conversationId))?._id);
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [call("task_read", { task_id: id })],
			content: "The sky research is done.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
		} satisfies ScenarioSelector);
		await expect(assistant(page).last()).toContainText("The sky research is done.", {
			timeout: 30_000,
		});

		// A follow-up: the model sends it to the same task.
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [call("task_send", { task_id: id, message: "And at sunset?" })],
			content: "I asked the task about sunsets.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
			routes: [
				{
					contains: TASK_PROMPT,
					scenario: { nonStreamContent: "At sunset it is orange.", nonStreamDelayMs: 3_000 },
				},
			],
		} satisfies ScenarioSelector);
		await page
			.getByPlaceholder("Ask anything")
			.fill("And what about at sunset? https://example.test/sunset");
		await page.getByRole("button", { name: "Send message" }).click();
		await expect(assistant(page).last()).toContainText("I asked the task about sunsets.", {
			timeout: 60_000,
		});
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [call("task_read", { task_id: id })],
			content: "At sunset the sky is orange.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
		} satisfies ScenarioSelector);
		await expect
			.poll(async () => (await taskRow(db, conversationId))?.runs, { timeout: 30_000 })
			.toBe(2);
		await expect(assistant(page).last()).toContainText("At sunset the sky is orange.", {
			timeout: 30_000,
		});
		const row = await taskRow(db, conversationId);
		expect(row?.state).toBe("done");
		expect(row?.result).toBe("At sunset it is orange.");
		// The second run was sent its whole earlier thread: the brief, its first answer, the follow-up.
		const second = (await mockOpenAI.requests()).filter(
			(r) =>
				r.path === "/v1/chat/completions" &&
				r.conversationId === conversationId &&
				JSON.stringify(r.body).includes(TASK_PROMPT) &&
				JSON.stringify(r.body).includes("And at sunset?")
		);
		expect(second.length).toBeGreaterThan(0);
		const seen = JSON.stringify(second.at(-1)?.body);
		expect(seen).toContain("Find out what colour the sky is.");
		expect(seen).toContain("The sky is blue (daytime).");
	});

	test("a working sub-agent is moved to the background from its card and carries on there", async ({
		page,
		db,
		session,
		mockOpenAI,
	}) => {
		const { conversationId } = await setup(page, db, session.sessionId);
		await page.goto(`${E2E_APP_BASE}/conversation/${conversationId}`);
		// The delegate call's own requests wait a long time; the task's, after the move, answer soon.
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [
				call("delegate", {
					title: "Licence comparison",
					task: "Compare the licences of the three tools.",
				}),
			],
			content: "The comparison carries on in the background.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
			routes: [
				{
					contains: TASK_PROMPT,
					scenario: { nonStreamContent: "All three are Apache-2.0.", nonStreamDelayMs: 500 },
				},
				{
					contains: "You are a sub-agent working for another assistant",
					scenario: { nonStreamContent: "unused", nonStreamDelayMs: 60_000 },
				},
			],
		} satisfies ScenarioSelector);
		await page
			.getByPlaceholder("Ask anything")
			.fill("Compare the licences at https://example.test/tools");
		await page.getByRole("button", { name: "Send message" }).click();
		const card = page.getByTestId("subagent-card");
		await expect(card.getByTestId("subagent-status")).toContainText("Working", { timeout: 60_000 });
		await card.getByTestId("subagent-to-background").click();
		await expect(card.getByTestId("subagent-status")).toContainText("Continues in background", {
			timeout: 30_000,
		});
		// The turn ends on its own, with the assistant's words.
		await expect(assistant(page).last()).toContainText(
			"The comparison carries on in the background.",
			{
				timeout: 60_000,
			}
		);

		const row = await taskRow(db, conversationId);
		expect(row?.title).toBe("Licence comparison");
		// It kept its thread: the brief first, the note that it was moved last (or what it did after).
		expect(row?.thread?.[0]).toMatchObject({
			role: "user",
			content: "Compare the licences of the three tools.",
		});
		const id = String(row?._id);
		await mockOpenAI.setScenario(conversationId, {
			toolCalls: [call("task_read", { task_id: id })],
			content: "The licence comparison is done.".split(/(?<= )/),
			chunkDelayMs: 10,
			finishReason: "stop",
		} satisfies ScenarioSelector);
		await expect
			.poll(async () => (await taskRow(db, conversationId))?.state, { timeout: 30_000 })
			.toBe("done");
		expect((await taskRow(db, conversationId))?.result).toContain("Apache-2.0");
		await expect(assistant(page).last()).toContainText("The licence comparison is done.", {
			timeout: 30_000,
		});
	});
});
