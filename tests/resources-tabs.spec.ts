/**
 * The Resources page's tab bar (it was the Workspace page), through the real app: each tab is an address
 * (`/resources?tab=<key>`), the current one is marked, and the sections that
 * absorbed Custom models and Local connectors (on in this stack through
 * LOCAL_CONNECTORS_ENABLED) are reachable, old addresses included.
 * What a tab's manager does is the per-area specs' business; this is the
 * frame around them.
 */
import { test, expect, E2E_APP_BASE } from "./fixtures.ts";

test("@smoke the Resources tabs navigate between managers, with Custom models and Local connectors as sections", async ({
	page,
}) => {
	await page.goto(`${E2E_APP_BASE}/resources`);

	// Six tabs at most; Custom models and Local connectors are sections now.
	await expect(page.getByRole("link", { name: "Custom models", exact: true })).toHaveCount(0);
	await expect(page.getByRole("link", { name: "Local connectors", exact: true })).toHaveCount(0);
	// A bare /resources is the Models tab, with the user's own models under it.
	await expect(page.getByRole("link", { name: "Models", exact: true })).toHaveAttribute(
		"aria-current",
		"page"
	);
	await expect(page.getByRole("heading", { name: "Your custom models", level: 2 })).toBeVisible();

	await page.getByRole("link", { name: "Connectors", exact: true }).click();
	await expect(page).toHaveURL(/\/resources\?tab=mcp$/);
	await expect(page.getByRole("heading", { name: "On your computers", level: 2 })).toBeVisible();
	await expect(page.getByRole("heading", { name: "Connect a computer" })).toBeVisible();

	// The address alone selects a tab, so a reload lands on the same one.
	await page.reload();
	await expect(page.getByRole("heading", { name: "Connect a computer" })).toBeVisible();
});

test("the old ?tab=local and ?tab=custom addresses redirect to their sections", async ({
	page,
}) => {
	await page.goto(`${E2E_APP_BASE}/resources?tab=local`);
	await expect(page).toHaveURL(/\/resources\?tab=mcp#on-your-machines$/);
	await expect(page.getByRole("heading", { name: "On your computers", level: 2 })).toBeVisible();

	await page.goto(`${E2E_APP_BASE}/resources?tab=custom`);
	await expect(page).toHaveURL(/\/resources\?tab=models#custom-models$/);
	await expect(page.getByRole("heading", { name: "Your custom models", level: 2 })).toBeVisible();
});

test("the old /workspace address redirects to /resources, query and sub-path kept", async ({
	page,
}) => {
	await page.goto(`${E2E_APP_BASE}/workspace`);
	await expect(page).toHaveURL(/\/resources$/);
	await expect(page.getByRole("heading", { name: "Resources", level: 1 })).toBeVisible();

	await page.goto(`${E2E_APP_BASE}/workspace?tab=mcp`);
	await expect(page).toHaveURL(/\/resources\?tab=mcp$/);

	// An old tab address from the Workspace days lands on its section in one hop.
	await page.goto(`${E2E_APP_BASE}/workspace?tab=local`);
	await expect(page).toHaveURL(/\/resources\?tab=mcp#on-your-machines$/);

	const res = await page.request.get(`${E2E_APP_BASE}/workspace/anything?tab=kb`, {
		maxRedirects: 0,
	});
	expect(res.status()).toBe(308);
	expect(res.headers()["location"]).toMatch(/\/resources\/anything\?tab=kb$/);
});
