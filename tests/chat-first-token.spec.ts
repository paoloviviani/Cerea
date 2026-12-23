/**
 * The first words of a reply now arrive on a second connection, opened after the send's 202.
 * This times them against the one-request `POST /conversation/:id`, with the same scripted model
 * on both, and fails if following costs the user a noticeable wait.
 */
import { randomUUID } from "node:crypto";
import { test, expect, E2E_APP_BASE } from "./fixtures.ts";

const RUNS = 7;
const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1];

test("the first token after a send and its events is not much later than on one request", async ({
	page,
	mockOpenAI,
	seedConversation,
	db,
}) => {
	test.setTimeout(120_000);
	await mockOpenAI.setDefaultScenario({
		content: ["Hello ", "from ", "the ", "model."],
		chunkDelayMs: 100,
		finishReason: "stop" as const,
	});
	await page.goto(`${E2E_APP_BASE}/`);

	const chat = async () => {
		const id = await seedConversation();
		const stored = await db.collection("conversations").findOne({ _id: id });
		return { id: id.toString(), parentId: (stored?.messages.at(-1)?.id ?? "") as string };
	};

	const oneRequest = async (target: { id: string; parentId: string }) =>
		page.evaluate(
			async ({ base, id, parentId }) => {
				const form = new FormData();
				form.append("data", JSON.stringify({ inputs: "hi", id: parentId, is_retry: false }));
				const from = performance.now();
				const response = await fetch(`${base}/conversation/${id}`, { method: "POST", body: form });
				if (!response.body) throw new Error(`no stream: ${response.status}`);
				const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
				let text = "";
				while (!text.includes('"type":"stream"')) {
					const { done, value } = await reader.read();
					if (done) throw new Error(`no token: ${text}`);
					text += value;
				}
				const taken = performance.now() - from;
				while (!(await reader.read()).done);
				return taken;
			},
			{ base: E2E_APP_BASE, ...target }
		);

	const sendThenFollow = async (target: { id: string; parentId: string }) =>
		page.evaluate(
			async ({ base, id, parentId, messageId, replyId }) => {
				const url = `${base}/api/v3/conversations/${id}/messages`;
				const from = performance.now();
				const response = await fetch(url, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						mode: "send",
						messageId,
						replyId,
						parentId,
						text: "hi",
						abilities: ["python"],
					}),
				});
				if (response.status !== 202) throw new Error(`not sent: ${await response.text()}`);
				const events = new EventSource(`${url}/${replyId}/events?after=0`);
				return await new Promise<number>((resolve) => {
					let taken = 0;
					const first = (event: MessageEvent) => {
						if (!taken && event.data.includes("Hello")) taken = performance.now() - from;
					};
					events.addEventListener("partStart", first);
					events.addEventListener("partDelta", first);
					events.addEventListener("end", () => {
						events.close();
						resolve(taken);
					});
				});
			},
			{ base: E2E_APP_BASE, messageId: randomUUID(), replyId: randomUUID(), ...target }
		);

	// The first of each also compiles and warms what later ones reuse.
	await oneRequest(await chat());
	await sendThenFollow(await chat());

	const before: number[] = [];
	const after: number[] = [];
	for (let i = 0; i < RUNS; i++) {
		before.push(await oneRequest(await chat()));
		after.push(await sendThenFollow(await chat()));
	}

	console.log(
		`first token, median of ${RUNS}: one request ${median(before).toFixed(0)} ms, send and events ${median(after).toFixed(0)} ms`
	);
	expect(median(after)).toBeGreaterThan(0);
	expect(median(after)).toBeLessThan(median(before) + 150);
});
