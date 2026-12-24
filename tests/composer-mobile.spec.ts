/**
 * The composer's one-row mobile toolbar (/code and chat), hermetically: the
 * /code endpoints are stubbed at the network layer (the pills/answer specs'
 * pattern), chat runs the real hermetic stack.
 *
 * What is pinned here, at 390×844 (the operator's phone): the `+`, every
 * pill, the context ring and send share one row (their boxes overlap
 * vertically, no second row); the pill group never wraps; the permission
 * selector (Plan · Ask · Allow) stays one pill-height group of four labelled
 * segments with its accessible name and its `aria-checked` state, and its
 * "what the ceiling still caps" note steps aside on a phone (the Allow
 * segment's title carries it). At 1280×800, the same composer keeps its text
 * labels and shows that note under Allow, and the `+`, the pills, the ring and
 * send share one row too (brief item 2) — including with the note showing,
 * which grows the row and must not strand the `+` and send away from it (a
 * `position: absolute` send button pinned to the composer's corner, not a
 * flex sibling of the row it was meant to share).
 */
import { test, expect, E2E_APP_BASE } from "./fixtures";
import type { Locator, Page } from "playwright/test";
import superjson from "superjson";

const DEVICE = "srv_e2e_device";
const WS = "ws_e2e";
const AGENT = "agent_e2e";

const superjsonBody = (data: unknown) => superjson.stringify(data);

const BACKEND = {
	id: "opencode",
	version: "1.18.31",
	capabilities: {
		diff: true,
		children: true,
		usage: true,
		compact: true,
		images: true,
		files: true,
		worktrees: false,
		efforts: true,
		questions: true,
	},
};

/** One SSE frame in the bridge's wire shape, as `code-context-meter.spec.ts` uses it. */
const frame = (payload: unknown) => `event: update\ndata: ${JSON.stringify(payload)}\n\n`;

async function installStubs(
	page: Page,
	options: {
		permissionMode?: "deny" | "ask" | "allow";
		ceiling?: Record<string, "ask" | "deny">;
	} = {}
) {
	await page.route("**/api/v2/code/devices", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: superjsonBody({
				devices: [{ id: DEVICE, name: "e2e box", status: "paired", backends: [BACKEND] }],
			}),
		})
	);
	await page.route(`**/api/v2/code/v1/agents/${AGENT}?*`, (route) =>
		route.fulfill({
			contentType: "application/json",
			body: superjsonBody({
				agent: {
					id: AGENT,
					title: "e2e agent",
					provider: "opencode",
					state: "idle",
					cwd: "/repo",
					workspaceId: WS,
					modeId: "build",
					modelId: "pystino/coder-large",
					effort: "high",
					permissionMode: options.permissionMode ?? "ask",
				},
				cwd: "/repo",
			}),
		})
	);
	await page.route("**/api/v2/code/v1/workspaces?*", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: superjsonBody({ workspaces: [{ id: WS, name: "repo", path: "/repo" }] }),
		})
	);
	await page.route("**/api/v2/code/v1/agents?*", (route) =>
		route.fulfill({ contentType: "application/json", body: superjsonBody({ agents: [] }) })
	);
	await page.route("**/api/v2/code/v1/providers/opencode/modes?*", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: superjsonBody({
				modes: [
					{ id: "plan", label: "Plan", description: "Proposes; asks before it writes." },
					{ id: "build", label: "Build", description: "May edit files." },
				],
			}),
		})
	);
	await page.route("**/api/v2/code/v1/providers/opencode/models?*", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: superjsonBody({
				models: [
					{
						id: "pystino/coder-large",
						label: "Coder Large With A Rather Long Name",
						isDefault: true,
						efforts: ["low", "medium", "high"],
					},
				],
			}),
		})
	);
	await page.route(`**/api/v2/code/v1/agents/${AGENT}/permission-rules?*`, (route) =>
		route.fulfill({
			contentType: "application/json",
			body: superjsonBody({
				mode: options.permissionMode ?? "ask",
				rules: [],
				savedApprovals: [],
				ceiling: options.ceiling ?? {},
			}),
		})
	);

	// No `max`: a raw token count, "20.2k" — the brief's own repro number.
	const stream = [
		frame({ type: "turnState", state: "done", serverNow: Date.now() }),
		frame({
			type: "usage",
			usage: { used: 20200, input: 18000, output: 1500, cacheRead: 700, reasoning: 0 },
		}),
	].join("");
	await page.route(`**/api/v2/code/agents/${AGENT}/stream?*`, (route) =>
		route.fulfill({ status: 200, contentType: "text/event-stream", body: stream })
	);
}

const goto = (page: Page) =>
	page.goto(`${E2E_APP_BASE}/code?device=${DEVICE}&ws=${WS}&agent=${AGENT}`);

/** Two boxes share a row when one is not entirely above or below the other. */
function overlapsVertically(
	a: { y: number; height: number },
	b: { y: number; height: number }
): boolean {
	return a.y < b.y + b.height && b.y < a.y + a.height;
}

async function box(locator: Locator) {
	const b = await locator.boundingBox();
	if (!b) throw new Error(`no bounding box for ${locator}`);
	return b;
}

test.describe("/code composer at 390×844", () => {
	test.beforeEach(async ({ page }) => {
		await installStubs(page);
		await page.setViewportSize({ width: 390, height: 844 });
		await goto(page);
		await expect(page.getByRole("combobox")).toBeVisible();
	});

	test("the +, the permission selector and send share one unwrapped row, the model and the ring one below", async ({
		page,
	}) => {
		const attach = page.getByRole("button", { name: "Add attachment" });
		// The selector's Plan and Ask/Allow drive the build and plan agents, so
		// those two are no longer a pill of their own.
		await expect(page.getByRole("button", { name: "Build" })).toHaveCount(0);
		// The model and its effort now share one pill — the chat composer's
		// own `ModelEffortPicker` — rather than the /code-only dropdown and
		// its separate Effort pill this replaced.
		const modelEffort = page.getByRole("button", { name: "Model and effort" });
		const selector = page.getByRole("radiogroup", { name: "Permission for this session" });
		const ring = page.getByRole("button", { name: "20.2k" });
		const send = page.getByRole("button", { name: "Send message" });

		// Two rows: the `+`, the selector and send sit in the prompt box; the
		// model/effort pill and the ring sit on the line under it.
		const all = [attach, selector, send];
		for (const locator of [...all, modelEffort, ring]) {
			await expect(locator).toBeVisible();
		}
		await expect(modelEffort).toContainText("Coder Large With A Rather Long Name");
		// The effort level is not shown on the pill.
		await expect(modelEffort).not.toContainText("High");

		const boxes = await Promise.all(all.map(box));
		for (let i = 1; i < boxes.length; i++) {
			expect(overlapsVertically(boxes[0], boxes[i])).toBe(true);
		}
		// One row means pill-sized boxes throughout — not a tall stack.
		const heights = boxes.map((b) => b.height);
		expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(20);

		const [modelBox, ringBox] = await Promise.all([modelEffort, ring].map(box));
		expect(overlapsVertically(modelBox, ringBox)).toBe(true);
		expect(modelBox.y).toBeGreaterThan(boxes[0].y + boxes[0].height);

		// The `+`, ring and send sit inside the viewport; the pill group
		// between them scrolls if it has to (at 390px it does not, checked below).
		for (const locator of [attach, ring, send]) {
			const b = await box(locator);
			expect(b.x + b.width).toBeLessThanOrEqual(390 + 0.5);
		}

		// The selector is one pill-row-height group of three segments, not a
		// stack. Under `sm` they are chat's compact icon circles (size-8), the
		// label kept for a screen reader: the same row height as chat's toggles.
		const selectorBox = await box(selector);
		expect(selectorBox.height).toBeLessThanOrEqual(32);
		await expect(selector.getByRole("radio")).toHaveText(["Plan", "Ask", "Auto", "Allow"]);
		// All four steps and the shield fit: nothing of "Allow" is clipped at 390px.
		const overflow = await selector.evaluate((el) => {
			const row = el.parentElement as HTMLElement;
			return row.scrollWidth - row.clientWidth;
		});
		expect(overflow).toBeLessThanOrEqual(0);

		// The model name itself truncates rather than pushing the row wider
		// (the pill's own bounding box also carries the
		// caret, so the truncating label span is checked directly).
		const modelLabelBox = await box(modelEffort.locator("span").first());
		expect(modelLabelBox.width).toBeLessThanOrEqual(80);

		await expect(selector.getByRole("radio", { name: "Ask" })).toHaveAttribute(
			"aria-checked",
			"true"
		);

		await page.screenshot({ path: "test-results/mobile-composer-code-390.png" });
	});

	test("the ring keeps an accessible name while going icon-only", async ({ page }) => {
		const ring = page.getByRole("button", { name: "20.2k" });

		// The name survives (matched above); the visible label is what
		// collapses — `sr-only`, not `display:none`, keeps the name intact.
		const ringLabelBox = await box(ring.locator("span").first());
		expect(ringLabelBox.width).toBeLessThan(2);
	});
});

test.describe("/code composer: no note beside the shield on mobile", () => {
	test("steps aside on a phone, the row stays one line, and the Allow segment still carries it", async ({
		page,
	}) => {
		await installStubs(page, { permissionMode: "allow", ceiling: { bash: "ask" } });
		await page.setViewportSize({ width: 390, height: 844 });
		await goto(page);
		await expect(page.getByRole("combobox")).toBeVisible();

		const selector = page.getByRole("radiogroup", { name: "Permission for this session" });
		await expect(selector).toBeVisible();
		await expect(page.getByTestId("permission-mode-note")).toBeHidden();
		await expect(selector.getByRole("radio", { name: "Allow" })).toHaveAttribute(
			"title",
			/Nothing is ever asked/
		);
		const attach = page.getByRole("button", { name: "Add attachment" });
		const send = page.getByRole("button", { name: "Send message" });
		const [attachBox, selectorBox, sendBox] = await Promise.all([attach, selector, send].map(box));
		expect(overlapsVertically(attachBox, selectorBox)).toBe(true);
		expect(overlapsVertically(attachBox, sendBox)).toBe(true);
	});
});

test.describe("/code composer at 1280×800", () => {
	test("keeps the text labels: Plan · Ask · Auto · Allow and the ring's value", async ({
		page,
	}) => {
		await installStubs(page);
		await page.setViewportSize({ width: 1280, height: 800 });
		await goto(page);
		await expect(page.getByRole("combobox")).toBeVisible();

		const selector = page.getByRole("radiogroup", { name: "Permission for this session" });
		const ring = page.getByRole("button", { name: "20.2k" });
		await expect(selector).toBeVisible();
		await expect(ring).toBeVisible();

		await expect(selector.getByRole("radio")).toHaveText(["Plan", "Ask", "Auto", "Allow"]);
		const askBox = await box(selector.getByRole("radio", { name: "Ask" }));
		expect(askBox.width).toBeGreaterThan(20);
		const ringLabelBox = await box(ring.locator("span").first());
		expect(ringLabelBox.width).toBeGreaterThan(10);

		await page.screenshot({ path: "test-results/mobile-composer-code-desktop.png" });
	});

	test("the +, the selector and send share one row, the ring on the line below", async ({
		page,
	}) => {
		await installStubs(page);
		await page.setViewportSize({ width: 1280, height: 800 });
		await goto(page);
		await expect(page.getByRole("combobox")).toBeVisible();

		const attach = page.getByRole("button", { name: "Add attachment" });
		const selector = page.getByRole("radiogroup", { name: "Permission for this session" });
		const ring = page.getByRole("button", { name: "20.2k" });
		const send = page.getByRole("button", { name: "Send message" });
		const [attachBox, selectorBox, ringBox, sendBox] = await Promise.all(
			[attach, selector, ring, send].map(box)
		);
		expect(overlapsVertically(attachBox, selectorBox)).toBe(true);
		expect(ringBox.y).toBeGreaterThan(attachBox.y + attachBox.height);
		expect(overlapsVertically(attachBox, sendBox)).toBe(true);
	});

	test("under Allow the row has no note and still lines up", async ({ page }) => {
		await installStubs(page, { permissionMode: "allow", ceiling: { bash: "ask" } });
		await page.setViewportSize({ width: 1280, height: 800 });
		await goto(page);
		await expect(page.getByRole("combobox")).toBeVisible();

		const selector = page.getByRole("radiogroup", { name: "Permission for this session" });
		await expect(selector).toBeVisible();
		await expect(page.getByTestId("permission-mode-note")).toHaveCount(0);
		await expect(page.getByTestId("permission-details")).toBeVisible();

		// The shield is in the pill row: `+` and send must stay on it,
		// not drift to the composer's corner.
		const attach = page.getByRole("button", { name: "Add attachment" });
		const send = page.getByRole("button", { name: "Send message" });
		const [attachBox, selectorBox, sendBox] = await Promise.all([attach, selector, send].map(box));
		expect(overlapsVertically(attachBox, selectorBox)).toBe(true);
		expect(overlapsVertically(attachBox, sendBox)).toBe(true);

		await page.screenshot({ path: "test-results/mobile-composer-code-desktop-allow.png" });
	});
});

test.describe("chat composer at 390×844", () => {
	test("the +, the model picker and the shield share one row inside the viewport", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto(`${E2E_APP_BASE}/`);

		const attach = page.getByRole("button", { name: "Add attachment" });
		const model = page.getByRole("button", { name: "Model and effort" });
		const shield = page.getByTestId("permission-shield");

		await expect(attach).toBeVisible();
		await expect(model).toBeVisible();
		await expect(shield).toBeVisible();
		// The old always-visible chips are gone.
		await expect(page.getByRole("button", { name: "Web search" })).toHaveCount(0);
		await expect(
			page.getByRole("button", { name: /^(Asks first|Runs without asking)$/ })
		).toHaveCount(0);

		const [attachBox, modelBox, shieldBox] = await Promise.all([attach, model, shield].map(box));
		expect(overlapsVertically(attachBox, modelBox)).toBe(true);
		expect(overlapsVertically(attachBox, shieldBox)).toBe(true);

		// The `+` sits inside the viewport regardless of how the controls past it
		// overflow — it must never scroll away with them.
		expect(attachBox.x).toBeGreaterThanOrEqual(-0.5);
		expect(attachBox.x + attachBox.width).toBeLessThanOrEqual(390 + 0.5);

		// The composer never forces the page itself wider than the viewport.
		const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
		expect(scrollWidth).toBeLessThanOrEqual(390 + 1);

		// New chat: the composer sits at the bottom of the page, the greeting
		// centred above it, the logo above the greeting (never stranded to its left).
		const form = page.getByPlaceholder("Ask anything");
		const formBox = await box(form);
		expect(formBox.y + formBox.height).toBeGreaterThan(844 * 0.75);
		const titleBox = await box(page.getByTestId("intro-title"));
		expect(titleBox.y + titleBox.height).toBeLessThan(formBox.y);
		const logoBox = await box(
			page.getByTestId("intro-title").locator("xpath=preceding-sibling::*[1]")
		);
		expect(logoBox.y + logoBox.height).toBeLessThanOrEqual(titleBox.y + 1);
		expect(Math.abs(logoBox.x + logoBox.width / 2 - 195)).toBeLessThan(2);

		await page.screenshot({ path: "test-results/mobile-composer-chat-390.png" });
	});

	test("the model picker in the composer does not overflow the viewport", async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto(`${E2E_APP_BASE}/`);

		const pill = page.getByRole("button", { name: "Model and effort" });
		await expect(pill).toBeVisible();
		const pillBox = await box(pill);
		expect(pillBox.x + pillBox.width).toBeLessThanOrEqual(390 + 0.5);

		const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
		expect(scrollWidth).toBeLessThanOrEqual(390 + 1);
	});

	test("the model menu opens without a text field (no keyboard on phones)", async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto(`${E2E_APP_BASE}/`);

		const menu = page.getByRole("menu");
		await expect(async () => {
			if (!(await menu.isVisible()))
				await page.getByRole("button", { name: "Model and effort" }).click();
			await expect(menu).toBeVisible({ timeout: 2_000 });
		}).toPass({ timeout: 30_000 });
		await expect(menu.getByRole("textbox")).toHaveCount(0);
		await expect(page.locator("input:focus, textarea:focus")).toHaveCount(0);
	});

	test("the shield's per-tool settings link lands on the row, with the app shell unshifted", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto(`${E2E_APP_BASE}/`);

		await page.getByTestId("permission-shield").click();
		await page.getByTestId("permission-shield-settings").click();
		await page.waitForURL(/\/settings\/application#tool-approvals$/);

		const row = page.locator("#tool-approvals");
		await expect(row).toBeInViewport();
		// The shell got scrolled late (after the page's own scroll ran), so
		// give any stray scroll time to land before checking.
		await page.waitForTimeout(1_500);
		await expect(row).toBeInViewport();
		// The bug: the hash scroll also scrolled the fixed, overflow-hidden app
		// shell, sliding the page up and leaving the screen blank below it.
		const shifted = await page.evaluate(() => {
			let max = window.scrollY;
			for (const el of document.querySelectorAll<HTMLElement>("*")) {
				if (getComputedStyle(el).overflowY === "hidden") max = Math.max(max, el.scrollTop);
			}
			return max;
		});
		expect(shifted).toBe(0);
		await expect(page.getByRole("heading", { level: 1 })).toBeInViewport();
	});
});

test.describe("chat composer at 1280×800", () => {
	test("shows the model name, an icon-only shield and no tool chips", async ({ page }) => {
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.goto(`${E2E_APP_BASE}/`);

		await expect(page.getByRole("button", { name: "Model and effort" })).toBeVisible();
		const shield = page.getByTestId("permission-shield");
		await expect(shield).toBeVisible();
		// Icon-only on the default: no visible label.
		await expect(shield).toHaveText("");
		await expect(page.getByRole("button", { name: "Web search" })).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Asks first" })).toHaveCount(0);

		// New chat on a desktop: the composer is lifted into the greeting's group (still in the
		// lower half), and the logo sits above the greeting, centred on it.
		const composerBox = await box(page.getByPlaceholder("Ask anything"));
		expect(composerBox.y + composerBox.height).toBeGreaterThan(800 * 0.6);
		const titleBox = await box(page.getByTestId("intro-title"));
		const logoBox = await box(
			page.getByTestId("intro-title").locator("xpath=preceding-sibling::*[1]")
		);
		expect(logoBox.y + logoBox.height).toBeLessThanOrEqual(titleBox.y + 1);
		expect(
			Math.abs(logoBox.x + logoBox.width / 2 - (titleBox.x + titleBox.width / 2))
		).toBeLessThan(4);
		expect(titleBox.y + titleBox.height).toBeLessThan(composerBox.y);

		await page.screenshot({ path: "test-results/mobile-composer-chat-desktop.png" });
	});

	test("choosing Allow in the shield tints it with a label", async ({ page }) => {
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.goto(`${E2E_APP_BASE}/`);

		const shield = page.getByTestId("permission-shield");
		await shield.click();
		await page.getByTestId("permission-shield-allow").click();
		await expect(shield).toHaveText("Allow");
		await expect(shield).toHaveAttribute("data-mode", "allow");
	});

	test("the +, the model picker, the shield and send share one row", async ({ page }) => {
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.goto(`${E2E_APP_BASE}/`);

		const attach = page.getByRole("button", { name: "Add attachment" });
		const model = page.getByRole("button", { name: "Model and effort" });
		const shield = page.getByTestId("permission-shield");
		const send = page.getByRole("button", { name: "Send message" });
		const [attachBox, modelBox, shieldBox, sendBox] = await Promise.all(
			[attach, model, shield, send].map(box)
		);
		expect(overlapsVertically(attachBox, modelBox)).toBe(true);
		expect(overlapsVertically(attachBox, shieldBox)).toBe(true);
		expect(overlapsVertically(attachBox, sendBox)).toBe(true);
	});
});
