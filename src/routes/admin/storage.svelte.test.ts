/** Administration → Storage: ending "Never expire" deletes files, so it takes a number and a yes. */
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

import Storage from "./storage/+page.svelte";
import { renderScreen, saveBar } from "#lib/components/__tests__/settingsScreen.ts";
import { unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";

vi.mock("$env/dynamic/public", () => ({ env: { PUBLIC_APP_NAME: "chat-ui" } }));

afterEach(async () => {
	await unmountRendered();
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

it("goes from Never expire to the wanted number of days in one confirmed save", async () => {
	let retentionDays = 0;
	const sent: unknown[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string, init?: RequestInit) => {
			if (init?.method === "PATCH") {
				const body = JSON.parse(String(init.body)) as { retentionDays: number };
				sent.push(body);
				retentionDays = body.retentionDays;
			}
			return Response.json({
				configurable: true,
				retentionDays,
				defaultDays: 90,
				maxDays: 3650,
				files: 4,
				bytes: 4096,
				expiring: { files: 2, bytes: 2048 },
				maxArtifactVersions: 0,
				maxArtifactVersionsEnv: 0,
				maxArtifactVersionsOverridden: false,
				maxArtifactVersionsLimit: 1000,
			});
		})
	);
	await renderScreen(Storage);
	await page.getByTestId("storage-forever").click();
	await expect.element(page.getByTestId("storage-days")).toHaveValue(90);
	expect(sent).toEqual([]);

	await page.getByTestId("storage-days").fill("365");
	await saveBar.save().click();
	await expect.element(page.getByTestId("storage-confirm-expire")).toBeVisible();
	expect(sent).toEqual([]);
	await page.getByRole("button", { name: "Let them expire" }).click();
	await vi.waitFor(() => expect(sent).toEqual([{ retentionDays: 365 }]));
	await vi.waitFor(() => expect(saveBar.isShown()).toBe(false));
	await expect.element(page.getByTestId("storage-days")).toHaveValue(365);
});
