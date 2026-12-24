/**
 * Paging a long agent session (step B): the stream's snapshot carries only
 * the newest page, and scrolling to the top pages the older ones in —
 * the visible message staying where it was, a "Loading earlier messages…"
 * row while a page is in flight, and a quiet "Start of the session" marker
 * at the top. Hermetic: a `FakeMachine` advertising `historyPaging`, whose
 * `session.sync` trims to the newest 40 (the fake's own contract, mirroring
 * galopin) and whose scripted `session.history` pages the seeded 100-message
 * transcript below any cursor.
 */
import { randomUUID } from "node:crypto";
import type { Page } from "playwright/test";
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
import type { Transcript } from "../src/lib/types/machineProtocol";

const TURNS = 50; // 100 messages: the newest 40 load, two pages page in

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
		{
			policy: { workspaceRoots: [], allowFreeModels: false },
			backends: [
				{
					id: "opencode",
					version: "9.9.9",
					capabilities: {
						diff: true,
						children: true,
						usage: true,
						compact: true,
						images: true,
						files: true,
						worktrees: false,
						questions: true,
						historyPaging: true,
					},
				},
			],
		}
	);
	await fake.hello();
	return fake;
}

async function pairAndStartSession(page: Page, name: string) {
	await page.goto(`${E2E_APP_BASE}/code`);
	await openComputers(page);
	await expect(sidebarComputer(page, name)).toBeVisible({ timeout: 15_000 });
	await page.getByRole("button", { name: "Confirm this computer" }).click();
	await page.getByRole("button", { name: "Add a workspace to this computer" }).click();
	await page.getByLabel("Directory on the computer").fill("/repo");
	await page.getByLabel("Title (optional)").fill("repo");
	await page.getByRole("dialog").getByRole("button", { name: "Add workspace" }).click();
	await expect(page.getByRole("link", { name: /^repo/ })).toBeVisible();
	await page.getByRole("button", { name: "Start a session in this workspace" }).click();
	await page.getByRole("button", { name: "Ask", exact: true }).click();
	await page.getByRole("button", { name: "Start session" }).click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
}

/** A transcript of `turns` user/assistant exchanges, like the load spec's. */
function seededTranscript(turns: number): Transcript {
	const messages: Transcript["messages"] = [];
	const filler = (i: number) => `Message number ${i} of the paged session. `.repeat(4);
	for (let i = 1; i <= turns; i += 1) {
		messages.push({
			message: {
				id: `msg_u_${i}`,
				role: "user",
				createdAt: new Date(i * 1000).toISOString(),
				clientMessageId: `c_${i}`,
			},
			parts: [
				{
					id: `part_u_${i}`,
					messageId: `msg_u_${i}`,
					role: "user",
					type: "text",
					text: `prompt ${i}: ${filler(i)}`,
				},
			],
		});
		messages.push({
			message: {
				id: `msg_a_${i}`,
				role: "assistant",
				createdAt: new Date(i * 1000 + 1).toISOString(),
			},
			parts: [
				{
					id: `part_a_${i}`,
					messageId: `msg_a_${i}`,
					role: "assistant",
					type: "text",
					text: `answer ${i}: ${filler(i)}`,
				},
				{
					id: `part_t_${i}`,
					messageId: `msg_a_${i}`,
					role: "assistant",
					type: "tool",
					callId: `call_${i}`,
					tool: "bash",
					status: "completed",
					input: { command: "ls" },
					output: "a.txt",
				},
			],
		});
	}
	return { messages, permissions: [], status: "idle", usage: null, todos: [] };
}

/** The viewport-relative top of the first element containing `needle`
 * inside the scroll container, or null when it is outside the viewport.
 *
 * Read as painted: late markdown grows the column a few lines' worth at a
 * time, and the column takes each growth back in a ResizeObserver before the
 * frame is painted. A script reading between the two sees a position no
 * reader ever does, so this reads from a later observer of the same frame. */
async function viewportOffset(page: Page, needle: string): Promise<number | null> {
	return page.evaluate(
		([text]) =>
			new Promise<number | null>((resolve) => {
				const scroller = document.querySelector('[aria-label="Chat messages"]');
				if (!scroller) return resolve(null);
				const read = () => {
					const box = scroller.getBoundingClientRect();
					const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
					let node = walker.nextNode();
					while (node) {
						if (node.textContent?.includes(text)) {
							const el = node.parentElement;
							if (!el) return null;
							const rect = el.getBoundingClientRect();
							if (rect.bottom > box.top && rect.top < box.bottom) return rect.top - box.top;
							return null;
						}
						node = walker.nextNode();
					}
					return null;
				};
				// A new observer is told at once, after the column's own (older) one.
				requestAnimationFrame(() => {
					const observer = new ResizeObserver(() => {
						observer.disconnect();
						resolve(read());
					});
					observer.observe(scroller);
				});
			}),
		[needle]
	);
}

/** The transcript has landed at the bottom and stopped growing: the column's landing follows late
 * height changes (markdown, fonts) for a moment, and a scroll made before it settles is undone by
 * it. A reader cannot scroll within those milliseconds; the test can. */
async function landedAtBottom(page: Page): Promise<void> {
	let last = "";
	await expect
		.poll(
			async () => {
				const now = await page.evaluate(() => {
					const el = document.querySelector('[aria-label="Chat messages"]');
					if (!el) return "none";
					const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
					return gap < 2 ? `bottom:${el.scrollHeight}` : `gap:${Math.round(gap)}`;
				});
				const stable = now.startsWith("bottom:") && now === last;
				last = now;
				return stable;
			},
			{ intervals: [300], timeout: 15_000 }
		)
		.toBe(true);
}

/** Scroll to the top the way a reader does: with the wheel. The column's scroll controller reads
 * an upward move with no gesture behind it, while the DOM changed in the last ~120ms, as the
 * browser's own doing (Safari clamping mid-swap) and undoes it back to the bottom. A bare
 * `scrollTo` is gestureless, so any late mutation (a status pill, a settling tool row) made the
 * scroll bounce back; a wheel is the input the controller honours. */
async function scrollToTop(page: Page): Promise<void> {
	const box = await page.locator('[aria-label="Chat messages"]').boundingBox();
	if (!box) throw new Error("the transcript has no box");
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	// A reader whose first flick did not move the page flicks again: a wheel the browser drops (CI saw
	// one that left the transcript exactly at the bottom for the whole 15 s) is not the thing under test
	await expect
		.poll(
			async () => {
				const top = await page.evaluate(
					() => document.querySelector('[aria-label="Chat messages"]')?.scrollTop ?? -1
				);
				if (top > 1) await page.mouse.wheel(0, -1_000_000);
				return top;
			},
			{ intervals: [250, 500, 500, 1_000], timeout: 15_000 }
		)
		.toBeLessThanOrEqual(1);
}

test.describe("paging a long agent session", () => {
	let fake: FakeMachine | null = null;

	test.afterEach(async ({ page }) => {
		fake?.close();
		fake = null;
		await page.close().catch(() => {});
	});

	test("scrolls up through older pages without jumping, to the start of the session", async ({
		page,
		db,
		session,
	}) => {
		const sub = `e2e-${randomUUID()}`;
		await seedUser(db, session.sessionId, sub);
		const name = `paged-${randomUUID().slice(0, 6)}`;
		fake = await connectFakeMachine(sub, name);
		await pairAndStartSession(page, name);

		const machine = fake;
		if (!machine) throw new Error("the fake machine was closed early");
		const created = machine.model.sessions.at(-1);
		if (!created) throw new Error("the pair flow created no session");
		const sessionId = created.id;
		const all = seededTranscript(TURNS).messages;
		machine.model.transcripts.set(sessionId, {
			messages: all,
			permissions: [],
			status: "idle",
			usage: null,
			todos: [],
		});
		// The older pages, served below any cursor like galopin serves
		// them — stalled behind a gate the test opens, so the loading row
		// and the pre-page position are observable, not raced.
		const gate: { release: (() => void) | null } = { release: null };
		machine.onOp("session.history", async (args: { before: string; limit: number }) => {
			await new Promise<void>((resolve) => (gate.release = resolve));
			gate.release = null;
			const idx = all.findIndex((entry) => entry.message.id === args.before);
			const older = idx < 0 ? [] : all.slice(0, idx);
			const kept = older.slice(-args.limit);
			return {
				messages: kept,
				hasMore: older.length > args.limit,
				...(kept.length ? { before: kept[0].message.id } : {}),
			};
		});

		await page.goto(`${E2E_APP_BASE}/code?device=${fake.deviceId}&agent=${sessionId}`);

		// The newest page loads, landed at the bottom: the first prompt is
		// above the fold, there is more behind it, and nothing pages yet.
		await expect(page.getByText(`answer ${TURNS}:`)).toBeVisible({ timeout: 30_000 });
		await expect.poll(() => viewportOffset(page, "prompt 1:"), { timeout: 15_000 }).toBe(null);
		await expect(page.getByText("Start of the session")).toHaveCount(0);
		await expect(page.getByText("Loading earlier messages…")).toHaveCount(0);
		await landedAtBottom(page);

		// First page up: the loading row shows while the fetch is stalled,
		// the top message holds still, then the older page lands above it.
		// The row appears before the machine even receives the request, so
		// the gate is awaited too — releasing nothing deadlocks the page.
		await scrollToTop(page);
		await expect(page.getByText("Loading earlier messages…")).toBeVisible({ timeout: 15_000 });
		await expect.poll(() => gate.release !== null, { timeout: 15_000 }).toBe(true);
		const held = await viewportOffset(page, "prompt 31:");
		expect(held, "the top message while the first page loads").not.toBe(null);
		gate.release?.();
		await expect(page.getByText("Loading earlier messages…")).toHaveCount(0, {
			timeout: 15_000,
		});
		await expect(page.getByText("prompt 11:")).toBeVisible({ timeout: 15_000 });
		const heldAfter = await viewportOffset(page, "prompt 31:");
		expect(heldAfter, "the top message after the first page lands").not.toBe(null);
		expect(Math.abs((heldAfter ?? 0) - (held ?? 0))).toBeLessThan(12);

		// Second page up: the rest of the transcript, then the start marker —
		// and scrolling past it fetches nothing more.
		await scrollToTop(page);
		await expect(page.getByText("Loading earlier messages…")).toBeVisible({ timeout: 15_000 });
		await expect.poll(() => gate.release !== null, { timeout: 15_000 }).toBe(true);
		gate.release?.();
		await expect(page.getByText("prompt 1:")).toBeVisible({ timeout: 15_000 });
		await expect(page.getByText("Start of the session")).toBeVisible({ timeout: 15_000 });
		await scrollToTop(page);
		// Nothing more to fetch: no loading row, even given a moment.
		await page.waitForTimeout(500);
		await expect(page.getByText("Loading earlier messages…")).toHaveCount(0);
	});
});
