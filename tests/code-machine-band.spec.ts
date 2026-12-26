import { routeComputers } from "./computersStub";
/**
 * The Agents list's machine bands, hermetically (the /code endpoints are stubbed at the network
 * layer, as in code-kebab-layout.spec.ts): every machine kind — the cloud environment, a service
 * machine, a plain one, a pending one — draws its header as a heading (no band), the list never
 * scrolls sideways at a phone's 390px, and a service machine carries its short label.
 *
 * Set E2E_BAND_SHOTS=<dir> to also write the full-viewport screenshots the owner reviews.
 */
import { test, expect, E2E_APP_BASE, openComputers } from "./fixtures";
import type { Page } from "playwright/test";

const CLOUD_ID = "a".repeat(24);
const DEVICES = [
	{
		id: "d-cloud",
		name: "Cloud environment",
		status: "paired",
		online: true,
		cloudEnvironmentId: CLOUD_ID,
	},
	{ id: "d-nas", name: "ubuntu-nas", status: "paired", online: true, agentRunMode: "service" },
	{ id: "d-lap", name: "Laptop", status: "paired", online: true },
	{ id: "d-new", name: "new-machine", status: "pending" },
];
const WORKSPACES: Record<string, unknown[]> = {
	"d-cloud": [{ id: "w-c", name: "workspace", path: "/home/user/workspace" }],
	"d-nas": [{ id: "w-n", name: "cloud_sync", path: "/srv/cloud_sync" }],
	"d-lap": [{ id: "w-l", name: "Home - this deployment", path: "/home/me" }],
};
const AGENTS: Record<string, Array<Record<string, unknown>>> = {
	"d-nas": [
		{
			id: "a1",
			title: "Backup",
			provider: "opencode",
			state: "idle",
			cwd: "/srv/cloud_sync",
			workspaceId: "w-n",
			modeId: "plan",
			modelId: "m",
		},
	],
	"d-lap": [
		{
			id: "a2",
			title: "Cerea",
			provider: "opencode",
			state: "running",
			cwd: "/home/me",
			workspaceId: "w-l",
			modeId: "plan",
			modelId: "m",
		},
	],
};
const ENV = {
	id: CLOUD_ID,
	slot: 1,
	name: "Cloud environment",
	state: "ready",
	creating: false,
	note: null,
	stopped: null,
	deviceId: "d-cloud",
	machine: {
		state: "running",
		diskMb: 47,
		limits: { memoryMb: 4096, cpus: 2, diskMb: 10240 },
		idleStopMinutes: 60,
	},
	createdAt: "2026-12-01T10:00:00.000Z",
	error: null,
};

async function stub(page: Page) {
	await routeComputers(page, DEVICES);
	await page.route("**/api/v3/workspaces?*", (r) => {
		const d = new URL(r.request().url()).searchParams.get("computerId") ?? "";
		return r.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ items: WORKSPACES[d] ?? [], nextCursor: null }),
		});
	});
	await page.route("**/api/v3/agents?*", (r) => {
		const d = new URL(r.request().url()).searchParams.get("computerId") ?? "";
		const items = (AGENTS[d] ?? []).map((agent) => ({ ...agent, engineId: agent.provider }));
		return r.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ items, nextCursor: null, complete: true }),
		});
	});
	const plain = (body: unknown) => ({
		contentType: "application/json",
		body: JSON.stringify(body),
	});
	const { deviceId, ...env } = ENV;
	await page.route("**/api/v3/cloud-environments", (r) =>
		r.request().method() === "GET"
			? r.fulfill(
					plain({
						enabled: true,
						reason: null,
						hostAvailable: true,
						gatewayAccess: { available: true, reason: null },
						limit: 3,
						used: 1,
						environments: [{ ...env, computerId: deviceId }],
					})
				)
			: r.continue()
	);
}

async function open(page: Page) {
	await page.goto(`${E2E_APP_BASE}/code?device=d-nas`);
	// On a phone the panel is in the drawer; on a wider screen it is already beside the page.
	if ((page.viewportSize()?.width ?? 0) < 768)
		await page.getByRole("button", { name: "Show computers in the menu" }).click();
	await openComputers(page);
	await expect(page.locator('[data-testid="device-band"]:visible')).toHaveCount(3 + 1);
}

const SIZES = [
	{ name: "phone-390", width: 390, height: 844, dpr: 2 },
	{ name: "desktop-1440", width: 1440, height: 900, dpr: 1 },
];

for (const size of SIZES) {
	test.describe(`at ${size.name}`, () => {
		test.use({
			deviceScaleFactor: size.dpr,
			// a phone is a touch device: `.nav-reveal` hides ⋯ on a hovering pointer, shows it on touch
			...(size.width < 500 ? { hasTouch: true, isMobile: true } : {}),
		});
		test(`machine headings hold at ${size.name}: grouped, labelled, no sideways scroll`, async ({
			page,
		}) => {
			await page.setViewportSize({ width: size.width, height: size.height });
			await stub(page);
			await open(page);

			const bands = page.locator('[data-testid="device-band"]:visible');
			// layout widths, not boxes on screen: the phone's drawer is still sliding in, and two
			// boxes read at different moments of a transform round differently
			const width = (el: HTMLElement) => el.offsetWidth;
			const bandWidth = await bands.first().evaluate(width);
			const rowWidth = await bands.first().getByTestId("device-row").evaluate(width);
			expect(rowWidth).toBeGreaterThan(0);
			// a machine is a heading with its own ground-less group: no band, no full-bleed wash
			expect(bandWidth).toBeGreaterThanOrEqual(rowWidth);
			const bg = await bands.first().evaluate((el) => getComputedStyle(el).backgroundColor);
			expect(bg).toBe("rgba(0, 0, 0, 0)");

			// the service machine says so, in its band; the plain one does not
			const nas = bands.filter({ hasText: "ubuntu-nas" });
			await expect(nas.getByTestId("device-run-mode")).toHaveText(/service/);
			await expect(nas.getByTestId("device-run-mode")).toContainText("Runs as a service");
			await expect(bands.filter({ hasText: "Laptop" }).getByTestId("device-run-mode")).toHaveCount(
				0
			);
			await expect(page.locator("details")).toHaveCount(0);

			// every machine's ⋯ is visible, inside the viewport and not clipped by the band
			const kebabs = bands.getByRole("button", { name: "Computer settings" });
			await expect(kebabs).toHaveCount(3);
			for (let i = 0; i < 3; i++) {
				await bands.nth(i).getByTestId("device-row").hover(); // desktop reveals ⋯ on hover
				const k = kebabs.nth(i);
				await expect(k).toBeVisible();
				await expect(k).toHaveCSS("opacity", "1");
				const b = await k.boundingBox();
				if (!b) throw new Error("no kebab box");
				expect(b.x).toBeGreaterThanOrEqual(0);
				expect(b.x + b.width).toBeLessThanOrEqual(size.width);
				const bandBox = await bands.nth(i).boundingBox();
				if (!bandBox) throw new Error("no band box");
				expect(b.x + b.width).toBeLessThanOrEqual(bandBox.x + bandBox.width);
			}

			// nothing scrolls sideways: the document and every scroller in the list
			const overflow = await page.evaluate(() => {
				const bad: string[] = [];
				if (document.documentElement.scrollWidth > document.documentElement.clientWidth)
					bad.push("document");
				for (const el of document.querySelectorAll('[data-testid="device-band"]')) {
					const p = el.parentElement?.parentElement?.parentElement;
					if (p && p.scrollWidth > p.clientWidth) bad.push("sidebar scroller");
				}
				return bad;
			});
			expect(overflow).toEqual([]);

			const dir = process.env.E2E_BAND_SHOTS;
			if (dir) {
				await page.addStyleTag({ content: ".nav-reveal{opacity:1 !important}" }); // desktop shows ⋯ on hover only; show all for the review shot
				await page.waitForTimeout(800); // the phone's drawer finishes sliding in
				for (const scheme of ["light", "dark"] as const) {
					if (size.width > 400 && scheme === "dark") continue;
					await page.emulateMedia({ colorScheme: scheme });
					await page.evaluate((s) => {
						document.documentElement.classList.toggle("dark", s === "dark");
					}, scheme);
					await page.screenshot({ path: `${dir}/agents-band-${size.name}-${scheme}.png` });
				}
			}
		});
	});
}
