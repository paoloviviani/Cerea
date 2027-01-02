import { describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import OpenElsewhereDialog from "./OpenElsewhereDialog.svelte";
import { CodeApiError } from "#lib/code/client.ts";
import { unlessOpenElsewhere } from "#lib/stores/openElsewhere.svelte.ts";

/** A send the computer refuses as open in a terminal until it is forced. */
function turn(force: boolean, agent: string) {
	const sent: boolean[] = [];
	const done = unlessOpenElsewhere(async (forced) => {
		sent.push(forced);
		if (!forced) {
			throw new CodeApiError("open elsewhere", 409, "open_elsewhere", { force, agent });
		}
	}).then(
		() => "sent",
		() => "not sent"
	);
	return { sent, done };
}

describe("OpenElsewhereDialog", () => {
	it("sends again with force on Continue here, and not on Cancel", async () => {
		await renderWithApp(OpenElsewhereDialog, {});
		const first = turn(true, "goose");
		await expect.element(page.getByText("This session may be open in a terminal")).toBeVisible();
		await expect.element(page.getByText(/goose changed it in the last two minutes/)).toBeVisible();
		await page.getByRole("button", { name: "Cancel" }).click();
		expect(await first.done).toBe("not sent");
		expect(first.sent).toEqual([false]);

		const second = turn(true, "opencode");
		await expect.element(page.getByText(/two turns run at once/)).toBeVisible();
		await page.getByRole("button", { name: "Continue here" }).click();
		expect(await second.done).toBe("sent");
		expect(second.sent).toEqual([false, true]);
	});

	it("says turns can be lost for Claude Code, which takes no lock", async () => {
		await renderWithApp(OpenElsewhereDialog, {});
		const t = turn(true, "Claude Code");
		await expect.element(page.getByText(/turns can be lost/)).toBeVisible();
		await page.getByRole("button", { name: "Cancel" }).click();
		expect(await t.done).toBe("not sent");
	});

	it("offers no way to force a session the engine locks", async () => {
		await renderWithApp(OpenElsewhereDialog, {});
		const t = turn(false, "vibe");
		await expect.element(page.getByText(/Close it there, then try again/)).toBeVisible();
		await expect
			.element(page.getByRole("button", { name: "Continue here" }))
			.not.toBeInTheDocument();
		await page.getByRole("button", { name: "OK" }).click();
		expect(await t.done).toBe("not sent");
		expect(t.sent).toEqual([false]);
	});
});
