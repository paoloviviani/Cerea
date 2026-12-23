/**
 * Settings → Appearance: the accent (the background is always the warm tone).
 *
 * What is pinned, end to end: picking applies instantly (attributes on <html>),
 * saves to the person's account, and comes back from the *server-rendered*
 * document on the next load (so there is no flash of blue while the client
 * boots); and that the remap really reaches Tailwind's compiled utilities
 * (`bg-blue-600`, the opacity ones, `text-gray-800`) and the semantic tokens,
 * in light and in dark. The defaults carry no attribute at all.
 */
import { test, expect, E2E_APP_BASE } from "./fixtures";
import type { Page } from "playwright/test";

const SETTINGS = `${E2E_APP_BASE}/settings/application`;

const saved = (page: Page) =>
	page.waitForResponse(
		(r) => r.request().method() === "PATCH" && new URL(r.url()).pathname.endsWith("/settings")
	);

/** The computed colour a probe element gets from the compiled stylesheet. */
async function utilityColours(page: Page) {
	return page.evaluate(() => {
		const probe = (cls: string, prop: "backgroundColor" | "color" | "borderTopColor") => {
			const el = document.createElement("div");
			el.className = cls;
			document.body.append(el);
			const value = getComputedStyle(el)[prop];
			el.remove();
			return value;
		};
		const mixed = (css: string) => {
			const el = document.createElement("div");
			el.style.backgroundColor = css;
			document.body.append(el);
			const value = getComputedStyle(el).backgroundColor;
			el.remove();
			return value;
		};
		return {
			solid: probe("bg-blue-600", "backgroundColor"),
			mid: probe("bg-blue-500", "backgroundColor"),
			subtle: probe("bg-blue-50", "backgroundColor"),
			ink: probe("text-gray-800", "color"),
			// An opacity modifier: Tailwind also writes a baked-in literal for this, which
			// would stay blue if the colour-mix form were not the one in force.
			tint: probe("bg-blue-500/10", "backgroundColor"),
			tintExpected: mixed("color-mix(in oklab, #009689 10%, transparent)"),
		};
	});
}

test.describe("Appearance", () => {
	test("@smoke the defaults carry no attribute and keep today's look", async ({ page }) => {
		const response = await page.goto(SETTINGS);
		expect(await response?.text()).not.toMatch(/<html[^>]*data-(accent|neutral)/);
		await expect(page.locator("html")).not.toHaveAttribute("data-accent", /.*/);
		await expect(page.locator("html")).not.toHaveAttribute("data-neutral", /.*/);

		await expect(page.getByRole("radio", { name: "Blue" })).toHaveAttribute("aria-checked", "true");
		// The background tone is not a setting: no row, no Neutral / Cool / Warm swatches.
		await expect(page.getByText("Background tone")).toHaveCount(0);
		for (const name of ["Neutral", "Cool", "Warm"]) {
			await expect(page.getByRole("radio", { name })).toHaveCount(0);
		}
		await expect(page.locator("body")).toHaveCSS("background-color", "rgb(251, 250, 247)"); // warm page

		await page.goto(`${E2E_APP_BASE}/`);
		await page.locator("textarea").first().fill("hello");
		await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
		await expect(page.getByRole("button", { name: "Send message" })).toHaveCSS(
			"background-color",
			"rgb(37, 99, 235)"
		);
	});

	test("Teal: instant, saved, and in the server-rendered <html> after a reload", async ({
		page,
	}) => {
		await page.goto(SETTINGS);
		const html = page.locator("html");

		const firstSave = saved(page);
		await page.getByRole("radio", { name: "Teal" }).click();
		// Instant: before the save has even come back.
		await expect(html).toHaveAttribute("data-accent", "teal");
		await expect(page.getByRole("radio", { name: "Teal" })).toHaveAttribute("aria-checked", "true");
		await expect(page.getByRole("radio", { name: "Blue" })).toHaveAttribute(
			"aria-checked",
			"false"
		);
		expect((await firstSave).ok()).toBe(true);

		// The document the server sends, before any script runs.
		const served = await (await page.request.get(SETTINGS)).text();
		expect(served).toMatch(/<html[^>]*data-accent="teal"/);

		await page.reload();
		await expect(html).toHaveAttribute("data-accent", "teal");
		await expect(page.getByRole("radio", { name: "Teal" })).toHaveAttribute("aria-checked", "true");

		// The send button, on the chat page.
		await page.goto(`${E2E_APP_BASE}/`);
		await page.locator("textarea").first().fill("hello");
		const send = page.getByRole("button", { name: "Send message" });
		await expect(send).toBeEnabled();
		await expect(send).toHaveCSS("background-color", "rgb(0, 120, 111)"); // teal-700
		await expect(send).toHaveCSS("color", "rgb(255, 255, 255)");

		// The remap reaches Tailwind's own utilities, not just the tokens.
		const c = await utilityColours(page);
		expect(c.solid).toBe("rgb(0, 120, 111)"); // bg-blue-600 → teal-700
		expect(c.mid).toBe("rgb(0, 150, 137)"); // bg-blue-500 → teal-600
		expect(c.subtle).toBe("rgb(240, 253, 250)"); // bg-blue-50 → teal-50
		expect(c.ink).toBe("rgb(39, 38, 36)"); // text-gray-800 → warm 800
		expect(c.tint).toBe(c.tintExpected); // bg-blue-500/10 → teal-600 at 10%
		await expect(page.locator("body")).toHaveCSS("background-color", "rgb(251, 250, 247)"); // warm page
	});

	test("back to Blue removes the attributes and the saved choice sticks", async ({ page }) => {
		await page.goto(SETTINGS);
		let save = saved(page);
		await page.getByRole("radio", { name: "Violet" }).click();
		await save;
		await expect(page.locator("html")).toHaveAttribute("data-accent", "violet");

		save = saved(page);
		await page.getByRole("radio", { name: "Blue" }).click();
		await save;
		await expect(page.locator("html")).not.toHaveAttribute("data-accent", /.*/);
		await expect(page.locator("html")).not.toHaveAttribute("data-neutral", /.*/);

		const served = await (await page.request.get(SETTINGS)).text();
		expect(served).not.toMatch(/<html[^>]*data-(accent|neutral)/);
	});

	test("works in dark mode too", async ({ page }) => {
		await page.emulateMedia({ colorScheme: "dark" });
		await page.goto(SETTINGS);
		const save = saved(page);
		await page.getByRole("radio", { name: "Teal" }).click();
		await save;

		await page.reload();
		const html = page.locator("html");
		await expect(html).toHaveClass(/dark/);
		await expect(html).toHaveAttribute("data-accent", "teal");
		const tokens = await page.evaluate(() => {
			const cs = getComputedStyle(document.documentElement);
			const read = (n: string) => cs.getPropertyValue(n).trim();
			return {
				accent: read("--colour-accent"),
				subtle: read("--colour-accent-subtle"),
				solid: read("--colour-accent-solid"),
				bg: read("--colour-bg"),
				surface: read("--colour-surface"),
			};
		});
		expect(tokens).toEqual({
			accent: "#00d5be", // teal-400
			subtle: "#022f2e", // teal-950
			solid: "#00786f", // teal-700, pinned across themes
			bg: "#0f0e0c", // warm page
			surface: "#1f1e1c", // warm card
		});
		await expect(page.locator("body")).toHaveCSS("background-color", "rgb(15, 14, 12)");
	});

	test("the swatches are a keyboard radio group", async ({ page }) => {
		await page.goto(SETTINGS);
		const save = saved(page);
		const blue = page.getByRole("radio", { name: "Blue" });
		await blue.focus();
		await page.keyboard.press("ArrowRight");
		await save;
		await expect(page.getByRole("radio", { name: "Violet" })).toBeFocused();
		await expect(page.getByRole("radio", { name: "Violet" })).toHaveAttribute(
			"aria-checked",
			"true"
		);
		await expect(page.locator("html")).toHaveAttribute("data-accent", "violet");
	});

	test("Sidebar and Background: instant, saved, in the server-rendered <html>, and gone on the defaults (Contrast is the default)", async ({
		page,
	}) => {
		await page.goto(SETTINGS);
		const html = page.locator("html");
		await expect(html).not.toHaveAttribute("data-sidebar", /.*/);
		await expect(html).not.toHaveAttribute("data-background", /.*/);
		// Contrast is the default now, so it is Flat that is written into <html>.
		await expect(page.getByRole("radio", { name: "Contrast" })).toHaveAttribute(
			"aria-checked",
			"true"
		);
		await expect(page.getByRole("radio", { name: "None" })).toHaveAttribute("aria-checked", "true");

		let save = saved(page);
		await page.getByRole("radio", { name: "Flat" }).click();
		await expect(html).toHaveAttribute("data-sidebar", "flat");
		await save;
		save = saved(page);
		await page.getByRole("radio", { name: "Glow" }).click();
		await expect(html).toHaveAttribute("data-background", "glow");
		await save;

		// The document the server sends, before any script runs: no flash.
		const served = await (await page.request.get(SETTINGS)).text();
		expect(served).toMatch(/<html[^>]*data-sidebar="flat"/);
		expect(served).toMatch(/<html[^>]*data-background="glow"/);
		await page.reload();
		await expect(html).toHaveAttribute("data-sidebar", "flat");
		await expect(html).toHaveAttribute("data-background", "glow");
		await expect(page.getByRole("radio", { name: "Flat" })).toHaveAttribute("aria-checked", "true");

		// Back to the default sidebar: the attribute goes, the pattern stays and paints the body,
		// and the sidebar is the Contrast surface, solid.
		save = saved(page);
		await page.getByRole("radio", { name: "Contrast" }).click();
		await save;
		await expect(html).not.toHaveAttribute("data-sidebar", /.*/);
		await page.goto(`${E2E_APP_BASE}/`);
		await expect(page.locator("body")).not.toHaveCSS("background-image", "none");
		await expect(page.locator("nav.app-sidebar:visible")).toHaveCSS(
			"background-color",
			"rgb(241, 240, 237)"
		);

		await page.goto(SETTINGS);
		save = saved(page);
		await page.getByRole("radio", { name: "None" }).click();
		await save;
		await expect(html).not.toHaveAttribute("data-sidebar", /.*/);
		await expect(html).not.toHaveAttribute("data-background", /.*/);
	});

	test("a focused field shows the accent on its own border, with nothing outside to be cut off", async ({
		page,
	}) => {
		for (const [path, field] of [
			["/chats", page.getByTestId("chats-search")],
			["/models", page.getByRole("searchbox", { name: "Search models by name" })],
			["/settings/application", page.locator("#language-select")],
		] as const) {
			await page.goto(`${E2E_APP_BASE}${path}`);
			await field.focus();
			await expect(field).toBeFocused();
			await expect(field).toHaveCSS("border-top-color", "rgb(29, 78, 216)"); // --colour-accent, blue-700
			// Tailwind composes box-shadow from transparent layers, so only a painted one counts.
			const shadow = await field.evaluate((el) => getComputedStyle(el).boxShadow);
			expect(shadow.replace(/rgba\(0, 0, 0, 0\) 0px 0px 0px 0px(, )?/g, "")).toMatch(/^(none)?$/);
		}
	});
});
