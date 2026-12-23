/**
 * A chat near the model's context window (ADR 0171): before the next answer the model writes a
 * summary of the oldest messages, and from then on it is sent the summary in their place. The page
 * says so and still shows every message. The seeded history is over 80% of the mock's window
 * (262,144 tokens).
 */
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { test, expect, waitForHydration, E2E_APP_BASE } from "./fixtures.ts";

const TURNS = 6;
const SUMMARY = "The notes: the budget is 4200 euros.";
const isSummaryRequest = (body: unknown) => JSON.stringify(body).includes("You write notes on");

function longChat() {
	const root = randomUUID();
	const ids = Array.from({ length: TURNS * 2 }, () => randomUUID());
	const messages: Record<string, unknown>[] = [
		{ id: root, from: "system", content: "", ancestors: [], children: [ids[0]] },
	];
	const path: string[] = [root];
	const now = new Date();
	const add = (id: string, message: Record<string, unknown>, child?: string) => {
		messages.push({
			id,
			ancestors: [...path],
			children: child ? [child] : [],
			createdAt: now,
			updatedAt: now,
			...message,
		});
		path.push(id);
	};
	for (let i = 0; i < TURNS; i += 1) {
		add(ids[2 * i], { from: "user", content: `question number ${i}` }, ids[2 * i + 1]);
		const uuid = `call-${i}`;
		add(
			ids[2 * i + 1],
			{
				from: "assistant",
				content: `answer number ${i}`,
				updates: [
					{
						type: "tool",
						subtype: "call",
						uuid,
						call: { name: "read_records", parameters: { page: i } },
					},
					{
						type: "tool",
						subtype: "result",
						uuid,
						result: {
							status: "success",
							call: { name: "read_records", parameters: { page: i } },
							outputs: [{ text: `RECORD-${i} ${"row of figures ".repeat(9_000)}` }],
						},
					},
					{ type: "stream", token: "", len: `answer number ${i}`.length },
					{ type: "finalAnswer", text: `answer number ${i}`, interrupted: false },
				],
			},
			ids[2 * i + 2]
		);
	}
	return { messages, rootMessageId: root };
}

test("a chat near the window is summarized once, and every message stays on the page", async ({
	page,
	db,
	session,
	mockOpenAI,
}) => {
	test.setTimeout(90_000);
	const _id = new ObjectId();
	await db.collection("conversations").insertOne({
		_id,
		sessionId: session.sessionId,
		title: "A long chat",
		model: "test-org/test-model",
		...longChat(),
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	const sent = async () =>
		(await mockOpenAI.requests()).filter((r) => r.path === "/v1/chat/completions");
	const send = async (text: string) => {
		await page.getByPlaceholder("Ask anything").fill(text);
		await page.getByRole("button", { name: "Send message" }).click();
	};

	await mockOpenAI.setDefaultScenario({
		content: ["Carrying on."],
		routes: [
			{ contains: "You write notes on", scenario: { initialDelayMs: 2_500, content: [SUMMARY] } },
		],
	});
	await page.goto(`${E2E_APP_BASE}/conversation/${_id}`);
	await waitForHydration(page);
	await expect(page.getByText("answer number 5")).toBeVisible();
	await send("what was the budget?");

	await expect(page.getByTestId("compaction-running")).toBeVisible({ timeout: 30_000 });
	await expect(page.getByTestId("compaction-done")).toBeVisible({ timeout: 30_000 });
	await expect(page.getByText("Carrying on.")).toBeVisible({ timeout: 30_000 });
	await page.getByRole("button", { name: "Show summary" }).click();
	await expect(page.getByTestId("compaction-done")).toContainText(SUMMARY);

	const first = await sent();
	expect(first.filter((r) => isSummaryRequest(r.body))).toHaveLength(1);
	expect(JSON.stringify(first.find((r) => isSummaryRequest(r.body))?.body)).toContain("RECORD-0");
	const answer = JSON.stringify(first.at(-1)?.body);
	expect(answer).toContain(SUMMARY);
	expect(answer).toContain("what was the budget?");
	expect(answer).not.toContain("RECORD-0");
	expect(answer).not.toContain("question number 0");
	// The latest turn stays whole, its tool result included.
	expect(answer).toContain("RECORD-5");

	await page.reload();
	await expect(page.getByTestId("compaction-done")).toBeVisible();
	await expect(page.getByText("question number 0")).toBeAttached();

	await mockOpenAI.setDefaultScenario({ content: ["Second answer."] });
	await send("and the deadline?");
	await expect(page.getByText("Second answer.")).toBeVisible({ timeout: 30_000 });
	const all = await sent();
	expect(all.filter((r) => isSummaryRequest(r.body))).toHaveLength(1);
	const next = JSON.stringify(all.at(-1)?.body);
	expect(next).toContain(SUMMARY);
	expect(next).not.toContain("RECORD-0");
});
