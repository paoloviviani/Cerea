/**
 * Background patterns (Settings → Appearance): answers have no surface of their own.
 *
 * An opaque answer column over Glow, Bold or Starlight reads as a box cut out of the page. The owner
 * reported it after it had shipped in every release since the patterns were added: the specs checked
 * that the pattern was saved and painted, never what a conversation looks like on top of it. So this
 * walks up from the answer's own text and expects nothing between it and the page to paint a fill, in
 * the chat and in the coding-agent session view. With no fill behind the text, the pattern itself has
 * to stay legible: Glow and Bold are computed in palettes.contrast.test.ts, Starlight (blurred, moving
 * layers) is measured here from pixels.
 */
import { test, expect, seedConversation, E2E_APP_BASE } from "./fixtures.ts";
import type { Locator, Page } from "playwright/test";
import type { Db } from "mongodb";
import sharp from "sharp";
import superjson from "superjson";

const PATTERNS = ["glow", "bold", "starlight"] as const;
const MODES = ["light", "dark"] as const;
const ACCENTS = ["blue", "violet", "teal", "green", "rose", "orange"] as const;
const ANSWER = "Dependency installation succeeded.";

async function choose(db: Db, sessionId: string, look: Record<string, string>) {
	await db.collection("settings").updateOne({ sessionId }, { $set: look });
}

/** Every element from the text up to (not including) <body> that paints a fill, a gradient, a shadow or a blur. */
async function filledAncestors(text: Locator): Promise<string[]> {
	return text.evaluate((start) => {
		// The markdown worker's result replaces the first render: a node caught in between has no page above it.
		if (!start.isConnected) return ["detached"];
		const found: string[] = [];
		for (let el: Element | null = start; el && el !== document.body; el = el.parentElement) {
			const css = getComputedStyle(el);
			// Any colour syntax, normalised to its alpha by a canvas.
			const ctx = document.createElement("canvas").getContext("2d");
			if (!ctx) throw new Error("no canvas");
			ctx.fillStyle = css.backgroundColor;
			ctx.fillRect(0, 0, 1, 1);
			const alpha = ctx.getImageData(0, 0, 1, 1).data[3];
			if (
				alpha > 0 ||
				css.backgroundImage !== "none" ||
				css.boxShadow !== "none" ||
				css.backdropFilter !== "none"
			) {
				found.push(`<${el.tagName.toLowerCase()} class="${el.className}">`);
			}
		}
		return found;
	});
}

async function openAgentSession(page: Page) {
	const json = (data: unknown) => ({
		contentType: "application/json",
		body: superjson.stringify(data),
	});
	await page.route("**/api/v2/code/devices", (route) =>
		route.fulfill(json({ devices: [{ id: "dev", name: "e2e box", status: "paired" }] }))
	);
	await page.route("**/api/v2/code/v1/agents/agent1?*", (route) =>
		route.fulfill(
			json({
				agent: {
					id: "agent1",
					title: "e2e agent",
					provider: "opencode",
					state: "idle",
					cwd: "/repo",
					workspaceId: "ws",
				},
			})
		)
	);
	await page.route("**/api/v3/workspaces?*", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				items: [{ id: "ws", name: "repo", path: "/repo" }],
				nextCursor: null,
			}),
		})
	);
	await page.route("**/api/v2/code/v1/agents?*", (route) => route.fulfill(json({ agents: [] })));
	await page.route("**/api/v2/code/v1/agents/agent1/subagents?*", (route) =>
		route.fulfill(json({ subagents: [] }))
	);
	const call = { name: "bash", parameters: { command: "npm ci" } };
	let sent = false;
	await page.route("**/api/v2/code/agents/agent1/stream?*", (route) => {
		const updates = [
			{ type: "turnState", state: "running", serverNow: Date.now() },
			{ type: "user", text: "Install the dependencies" },
			{ type: "tool", subtype: "call", uuid: "t1", call },
			{
				type: "tool",
				subtype: "result",
				uuid: "t1",
				result: { status: "success", call, outputs: [{ text: "done" }], display: true },
			},
			{ type: "stream", token: ANSWER },
			{ type: "turnState", state: "done", serverNow: Date.now() },
		];
		const body = sent
			? ""
			: updates.map((u) => `event: update\ndata: ${JSON.stringify(u)}\n\n`).join("") +
				"event: end\ndata: {}\n\n";
		sent = true;
		return route.fulfill({
			status: 200,
			contentType: "text/event-stream",
			body: `retry: 250\n\n${body}`,
		});
	});
	await page.goto(`${E2E_APP_BASE}/code?device=dev&ws=ws&agent=agent1`);
}

for (const background of PATTERNS) {
	for (const mode of MODES) {
		test(`no box behind the answers: ${background}, ${mode}`, async ({ page, db, session }) => {
			await choose(db, session.sessionId, { background });
			await page.emulateMedia({ colorScheme: mode });
			const id = await seedConversation(db, session.sessionId, {
				messages: [
					{ from: "system", content: "" },
					{ from: "user", content: "Install the dependencies" },
					{ from: "assistant", content: ANSWER },
				],
			});

			await page.goto(`${E2E_APP_BASE}/conversation/${id}`);
			await expect(page.locator("html")).toHaveAttribute("data-background", background);
			const answer = page.locator('[data-message-role="assistant"]').getByText(ANSWER);
			await expect(answer).toBeVisible();
			await expect.poll(() => filledAncestors(answer)).toEqual([]);

			// The pinned search on the Chats page was the same fault: a page-coloured band on the pattern.
			await page.goto(`${E2E_APP_BASE}/chats`);
			await expect(page.locator("html")).toHaveAttribute("data-background", background);
			const search = page.getByTestId("chats-search-bar");
			await expect(search).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
			await expect(search).toHaveCSS("background-image", "none");

			await openAgentSession(page);
			await expect(page.locator("html")).toHaveAttribute("data-background", background);
			const reply = page.locator('[data-message-role="assistant"]').getByText(ANSWER);
			await expect(reply).toBeVisible();
			await expect.poll(() => filledAncestors(reply)).toEqual([]);
		});
	}
}

const channel = (v: number) => {
	const s = v / 255;
	return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = ([r, g, b]: number[]) =>
	0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

for (const mode of MODES) {
	test(`Starlight keeps text at 4.5:1 with every accent, ${mode}`, async ({
		page,
		db,
		session,
	}) => {
		await page.emulateMedia({ colorScheme: mode });
		await choose(db, session.sessionId, { background: "starlight" });
		await page.goto(`${E2E_APP_BASE}/`);
		await expect(page.locator(".layer .blob")).toHaveCount(3);
		// Only the page and the blobs: the 1 to 3 px dots are decoration, not a ground for text.
		await page.addStyleTag({
			content: "body * { visibility: hidden } .layer .blobs, .layer .blob { visibility: visible }",
		});
		const failures: string[] = [];
		for (const accent of ACCENTS) {
			const inks = await page.evaluate((value) => {
				document.documentElement.setAttribute("data-accent", value);
				const css = getComputedStyle(document.documentElement);
				return ["--colour-text", "--colour-text-muted", "--colour-text-faint"].map((name) => ({
					name,
					hex: css.getPropertyValue(name).trim(),
				}));
			}, accent);
			for (const at of [0, 1]) {
				// Both ends of the drift, held still.
				await page.evaluate((end) => {
					for (const animation of document.getAnimations()) {
						const timing = animation.effect?.getComputedTiming();
						if (!timing || timing.iterations !== Infinity) continue;
						animation.pause();
						animation.currentTime = Number(timing.delay) + end * Number(timing.duration);
					}
				}, at);
				const { data, info } = await sharp(await page.screenshot())
					.removeAlpha()
					.raw()
					.toBuffer({ resolveWithObject: true });
				const seen = new Set<number>();
				for (let i = 0; i < data.length; i += info.channels) {
					seen.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
				}
				// A pattern was really painted, so this is not a measurement of the bare page.
				expect(seen.size).toBeGreaterThan(20);
				const grounds = [...seen].map((c) => luminance([c >> 16, (c >> 8) & 255, c & 255]));
				for (const { name, hex } of inks) {
					const ink = luminance([1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)));
					const worst = Math.min(...grounds.map((ground) => contrast(ink, ground)));
					if (worst < 4.5) failures.push(`${accent} at ${at}: ${name} ${worst.toFixed(2)}:1`);
				}
			}
		}
		expect(failures).toEqual([]);
	});
}
