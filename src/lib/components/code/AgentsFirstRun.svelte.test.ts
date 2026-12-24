import { describe, it, expect, vi } from "vitest";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import AgentsFirstRun from "./AgentsFirstRun.svelte";
import { cloud } from "#lib/stores/cloudEnvironments.svelte.ts";
import { computersBranch, setComputersOpen } from "#lib/stores/codeComputers.svelte.ts";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));
vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listDevices: async () => ({ devices: [] }),
}));

describe("the Agents first screen with no computer", () => {
	it("explains what an agent is and offers one step", async () => {
		const screen = await renderWithApp(AgentsFirstRun, {});
		await expect.element(screen.getByText("Agents work on your computer")).toBeVisible();
		await expect.element(screen.getByText(/asks you before anything that matters/)).toBeVisible();
		await expect.element(screen.getByRole("button", { name: "Pair a computer" })).toBeVisible();
	});

	it("opens the pair dialog from the button", async () => {
		const screen = await renderWithApp(
			AgentsFirstRun,
			{},
			{
				page: {
					data: {
						codeOidcIssuerUrl: "https://i.example/r",
						codeGatewayOrigin: "https://g.example",
					},
				},
				publicConfig: { PUBLIC_ORIGIN: "https://chat.example" },
			}
		);
		await screen.getByRole("button", { name: "Pair a computer" }).click();
		await expect.element(screen.getByRole("dialog")).toBeVisible();
	});
});

describe("a cloud create from the first screen", () => {
	it("opens Computers once, remembering nothing, and leaves it closed once closed", async () => {
		localStorage.clear();
		computersBranch.open = false;
		computersBranch.restored = false;
		const screen = await renderWithApp(AgentsFirstRun, {});
		cloud.pending = [{ key: "create-1", name: "cloud" }];
		await vi.waitFor(() => expect(computersBranch.open).toBe(true));
		expect(localStorage.getItem("nav.computers.open")).toBeNull();
		setComputersOpen(false);
		cloud.pending = [...cloud.pending];
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(computersBranch.open).toBe(false);
		screen.unmount();
		// Back on the screen while the create still runs.
		const again = await renderWithApp(AgentsFirstRun, {});
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(computersBranch.open).toBe(false);
		again.unmount();
		cloud.pending = [];
	});
});
