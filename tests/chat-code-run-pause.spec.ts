/**
 * A page that goes to the background while `execute_code` is still warming up
 * Python (a phone locking its screen) must not lose the run: the server keeps
 * the parked turn waiting past its ordinary deadline, and on return the page
 * restarts the run and the turn finishes with the model having SEEN the output,
 * not the "execution environment unavailable" fallback.
 *
 * The warm-up is held by delaying the Pyodide runtime request. The ordinary deadline
 * passing is simulated by moving the parked row's `resumeAt` a few seconds ahead just before
 * the page hides, so the original deadline runs out while the page is "away". It is not put in
 * the past: the sweeper (every 10 s) would claim an already-expired row before the pause signal
 * lands, and the signal then gets a 409 and the poll below never sees an extended deadline (C166).
 */
import { ObjectId } from "mongodb";
import { test, expect, E2E_APP_BASE, waitForHydration } from "./fixtures.ts";

const CODE = "print('RESUME' + 'OUT:' + str(6 * 7))";

test("a run paused in the background past the original deadline resumes and the model sees its output", async ({
	page,
	db,
	mockOpenAI,
}) => {
	test.setTimeout(240_000);
	await mockOpenAI.setDefaultScenario({
		routes: [
			{
				// The round after the tool result: the output text is in the request.
				contains: "RESUMEOUT:42",
				scenario: { content: ["Got the output."], chunkDelayMs: 10, finishReason: "stop" },
			},
		],
		toolCalls: [
			{ id: "call_code", name: "execute_code", arguments: JSON.stringify({ code: CODE }) },
		],
		content: ["Running it."],
		chunkDelayMs: 10,
		finishReason: "stop",
	});

	// Hold the Python runtime: the warm-up is still pending when the page hides.
	let release: () => void = () => undefined;
	const gate = new Promise<void>((resolve) => (release = resolve));
	await page.context().route("**/pyodide/pyodide.mjs", async (route) => {
		await gate;
		await route.continue();
	});

	await page.goto(`${E2E_APP_BASE}/`);
	await waitForHydration(page);
	await page.getByPlaceholder("Ask anything").fill("please compute PAUSEDRUN");
	await page.getByRole("button", { name: "Send message" }).click();
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);

	// This conversation's own parked row (never a bare `findOne`: an older row would answer it).
	const conversationId = new ObjectId(/conversation\/([a-f0-9]{24})/.exec(page.url())?.[1]);
	const parkedRow = () => db.collection("parkedCalls").findOne({ kind: "code", conversationId });

	const card = page.getByTestId("code-execution-card");
	await expect(card).toBeVisible({ timeout: 60_000 });

	// The ordinary deadline is about to run out as far as the row is concerned (far enough ahead
	// that no sweep can claim the row before the pause signal below reaches the server)...
	const originalDeadline = Date.now() + 8_000;
	await db
		.collection("parkedCalls")
		.updateOne(
			{ kind: "code", status: "waiting", conversationId },
			{ $set: { resumeAt: new Date(originalDeadline) } }
		);
	// ...and the page goes to the background right then.
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "hidden",
		});
		document.dispatchEvent(new Event("visibilitychange"));
	});

	// The pause signal pushes the deadline well past its ordinary length.
	await expect
		.poll(
			async () => {
				const row = await parkedRow();
				return row ? row.resumeAt.getTime() - Date.now() : 0;
			},
			{ timeout: 15_000 }
		)
		.toBeGreaterThan(5 * 60_000);

	// The original deadline passes and a sweep runs after it (every 10 s): the turn is still waiting.
	await page.waitForTimeout(Math.max(0, originalDeadline + 11_000 - Date.now()));
	const waiting = await parkedRow();
	expect(waiting?.status).toBe("waiting");

	// Back in the foreground, with the runtime released.
	release();
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "visible",
		});
		document.dispatchEvent(new Event("visibilitychange"));
	});

	const message = page.locator('[data-message-role="assistant"]').last();
	await expect(message).toContainText("Got the output.", { timeout: 120_000 });
	await expect(message).not.toContainText("unavailable");

	const requests = await mockOpenAI.requests();
	const bodies = requests.map((r) => JSON.stringify(r.body));
	expect(bodies.some((b) => b.includes("RESUMEOUT:42") && b.includes('"role":"tool"'))).toBe(true);
	expect(bodies.some((b) => b.includes("gave no answer before the deadline"))).toBe(false);
});
