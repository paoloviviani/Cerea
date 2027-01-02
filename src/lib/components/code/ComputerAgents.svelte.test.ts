import { describe, it, expect, vi, beforeEach } from "vitest";
import { page as browserPage } from "vitest/browser";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import ComputerAgents from "./ComputerAgents.svelte";
import type { CodeDeviceView } from "#lib/codeApi.ts";

/** The Computers page's "Agents and profiles" block: what it shows folded and open, and what its
 * menus send. */
const api = vi.hoisted(() => ({
	getInstalledAgents: vi.fn(),
	setDefaultAgent: vi.fn(),
	setAgentSetup: vi.fn(),
	setAgentTools: vi.fn(),
	getDelegateProfiles: vi.fn(),
	setDelegateProfiles: vi.fn(),
	listProviderModels: vi.fn(),
}));

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	...api,
}));

const VIBE = "acp:@mistralai/mistral-vibe";
const agent = (over: Record<string, unknown>) => ({
	default: false,
	state: "ready",
	skill: true,
	...over,
});

const device = {
	id: "d1",
	name: "workstation",
	online: true,
	backends: [
		{ id: "opencode", engine: "opencode", capabilities: {} },
		{ id: VIBE, engine: "vibe", capabilities: {} },
	],
	machine: { capabilities: { agents: true, delegateProfiles: true } },
} as unknown as CodeDeviceView;

const onrequest = vi.fn();
const mount = () => renderWithApp(ComputerAgents, { device, onrequest }, undefined);

beforeEach(() => {
	localStorage.clear();
	onrequest.mockReset();
	api.getInstalledAgents
		.mockReset()
		.mockResolvedValue([
			agent({ engine: "opencode", name: "opencode", engineId: "opencode", default: true }),
			agent({ engine: "vibe", name: "Mistral Vibe", engineId: VIBE, version: "3.2.9" }),
			agent({ engine: "goose", name: "goose", state: "failed", detail: "goose did not start." }),
		]);
	api.setDefaultAgent.mockReset().mockResolvedValue([]);
	api.setAgentSetup.mockReset().mockResolvedValue([]);
	api.setAgentTools.mockReset().mockResolvedValue([]);
	api.getDelegateProfiles.mockReset().mockResolvedValue({
		default: "quick",
		profiles: [
			{ name: "quick", model: "gw/nano", engine: "vibe" },
			{ name: "second", model: "gw/deep" },
		],
	});
	api.setDelegateProfiles.mockReset().mockImplementation(async (_id, set) => set);
	api.listProviderModels.mockReset().mockResolvedValue({
		models: [
			{ id: "gw/nano", label: "Nano" },
			{ id: "gw/deep", label: "Deep" },
		],
	});
});

const block = () => browserPage.getByTestId("computer-agents-block");

describe("ComputerAgents", () => {
	it("starts folded, with the agents, the failed one marked and the number of profiles", async () => {
		await browserPage.viewport(1200, 800);
		mount();
		await expect.element(block()).toMatchTextContent("2 profiles");
		await expect.element(block()).toMatchTextContent("Mistral Vibe");
		await expect.element(block()).toMatchTextContent("Failed");
		expect(browserPage.getByTestId("computer-agent").elements()).toHaveLength(0);
	});

	it("opens, is remembered, and shows each agent and profile", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await screen.getByRole("button", { name: /Mistral Vibe/ }).click();
		expect(localStorage.getItem("codeAgentsOpen:d1")).toBe("1");
		await expect.element(block()).toMatchTextContent("3.2.9 · Uses Cerea's settings");
		await expect.element(block()).toMatchTextContent("goose did not start.");
		await expect.element(block()).toMatchTextContent("Mistral Vibe · Nano");
		await expect.element(block()).toMatchTextContent("opencode · Deep");
		// The default agent and a failed one offer no "Make default".
		expect(screen.getByRole("button", { name: "Actions for opencode" }).elements()).toHaveLength(0);
		expect(screen.getByRole("button", { name: "Actions for goose" }).elements()).toHaveLength(0);
	});

	it("makes an agent the default", async () => {
		await browserPage.viewport(1200, 800);
		localStorage.setItem("codeAgentsOpen:d1", "1");
		const screen = await mount();
		await screen.getByRole("button", { name: "Actions for Mistral Vibe" }).click();
		await browserPage.getByRole("menuitem", { name: "Make default" }).click();
		expect(api.setDefaultAgent).toHaveBeenCalledWith("d1", "vibe");
	});

	it("reads an agent's models again, and says what came of it", async () => {
		await browserPage.viewport(1200, 800);
		localStorage.setItem("codeAgentsOpen:d1", "1");
		const able = {
			...device,
			machine: { capabilities: { ...device.machine?.capabilities, modelRefresh: true } },
		} as unknown as CodeDeviceView;
		const screen = await renderWithApp(ComputerAgents, { device: able, onrequest }, undefined);
		// A failed agent has nothing to read.
		expect(screen.getByRole("button", { name: "Actions for goose" }).elements()).toHaveLength(0);
		const refresh = async () => {
			await screen.getByRole("button", { name: "Actions for opencode" }).click();
			await browserPage.getByRole("menuitem", { name: "Refresh models" }).click();
		};
		await refresh();
		expect(api.listProviderModels).toHaveBeenLastCalledWith("d1", "opencode", undefined, true);
		await expect.element(block()).toMatchTextContent("Up to date: 2 models.");
		api.listProviderModels.mockRejectedValue(new Error("the gateway did not answer"));
		await refresh();
		await expect.element(block()).toMatchTextContent("the gateway did not answer");
		await vi.waitFor(() => expect(block().element().textContent).not.toContain("Up to date"));
	});

	it("changes whose settings an agent uses, after asking", async () => {
		await browserPage.viewport(1200, 800);
		localStorage.setItem("codeAgentsOpen:d1", "1");
		api.getInstalledAgents.mockResolvedValue([
			agent({
				engine: "opencode",
				name: "opencode",
				default: true,
				setup: "cerea",
				canChangeSetup: true,
			}),
			agent({
				engine: "goose",
				name: "goose",
				default: false,
				setup: "own",
				canChangeSetup: true,
			}),
		]);
		const screen = await mount();
		await expect.element(block()).toMatchTextContent("Uses your own settings, and asks only");
		// The default agent has a menu too, for this.
		await screen.getByRole("button", { name: "Actions for opencode" }).click();
		await browserPage.getByRole("menuitem", { name: "Use my own settings" }).click();
		await expect.element(browserPage.getByText(/Plan still prevents changes/)).toBeVisible();
		expect(api.setAgentSetup).not.toHaveBeenCalled();
		await browserPage.getByRole("button", { name: "Use my own settings" }).click();
		await vi.waitFor(() => expect(api.setAgentSetup).toHaveBeenCalledWith("d1", "opencode", "own"));
	});

	it("does not promise Plan for an agent that cannot be held to it", async () => {
		await browserPage.viewport(1200, 800);
		localStorage.setItem("codeAgentsOpen:d1", "1");
		api.getInstalledAgents.mockResolvedValue([
			agent({ engine: "goose", name: "goose", setup: "cerea", canChangeSetup: true }),
		]);
		const screen = await mount();
		await screen.getByRole("button", { name: "Actions for goose" }).click();
		await browserPage.getByRole("menuitem", { name: "Use my own settings" }).click();
		await expect.element(browserPage.getByText(/Plan is not offered/)).toBeVisible();
		expect(browserPage.getByText(/Plan still prevents/).elements()).toHaveLength(0);
	});

	it("adds and removes Cerea's tools, and says when it cannot", async () => {
		await browserPage.viewport(1200, 800);
		localStorage.setItem("codeAgentsOpen:d1", "1");
		api.getInstalledAgents.mockResolvedValue([
			agent({ engine: "opencode", name: "opencode", default: true, tools: "missing" }),
			agent({ engine: "vibe", name: "Mistral Vibe", default: true, tools: "installed" }),
			agent({ engine: "goose", name: "goose", default: true, tools: "conflict" }),
		]);
		// The stand-in answers with what was there, so that both controls stay.
		api.setAgentTools.mockImplementation(() => api.getInstalledAgents("d1"));
		const screen = await mount();
		await expect.element(block()).toMatchTextContent("another entry");
		await expect.element(block()).toMatchTextContent("your connectors");
		await screen.getByRole("button", { name: "Actions for Mistral Vibe" }).click();
		await browserPage.getByRole("menuitem", { name: "Remove Cerea's tools" }).click();
		expect(api.setAgentTools).toHaveBeenLastCalledWith("d1", "vibe", false);
		api.setAgentTools.mockClear();
		await screen.getByRole("button", { name: "Add Cerea's tools" }).click();
		expect(api.setAgentTools).toHaveBeenLastCalledWith("d1", "opencode", true);
	});

	it("changes the set as it is now, not as it was when the page read it", async () => {
		await browserPage.viewport(1200, 800);
		localStorage.setItem("codeAgentsOpen:d1", "1");
		const screen = await mount();
		await expect.element(block()).toMatchTextContent("Mistral Vibe · Nano");
		api.getDelegateProfiles.mockResolvedValue({
			default: "quick",
			profiles: [
				{ name: "quick", model: "gw/nano", engine: "vibe" },
				{ name: "second", model: "gw/deep", engine: "opencode" },
				{ name: "added-elsewhere", model: "gw/deep", engine: "opencode" },
			],
		});
		await screen.getByRole("button", { name: "Actions for profile second" }).click();
		await browserPage.getByRole("menuitem", { name: "Make default" }).click();
		await vi.waitFor(() => expect(api.setDelegateProfiles).toHaveBeenCalled());
		expect(api.setDelegateProfiles.mock.calls[0][1]).toMatchObject({ default: "second" });
		expect(api.setDelegateProfiles.mock.calls[0][1].profiles).toHaveLength(3);
	});

	it("reads again while an agent is starting, and stops once it is ready", async () => {
		await browserPage.viewport(1200, 800);
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const starting = agent({ engine: "goose", name: "goose", state: "starting" });
			api.getInstalledAgents.mockResolvedValue([starting]);
			mount();
			await vi.waitFor(() => expect(api.getInstalledAgents).toHaveBeenCalled());
			await expect.element(block()).toMatchTextContent("2 profiles");
			api.getInstalledAgents.mockResolvedValue([{ ...starting, state: "ready" }]);
			await vi.advanceTimersByTimeAsync(4000);
			const calls = api.getInstalledAgents.mock.calls.length;
			expect(calls).toBeGreaterThanOrEqual(2);
			await vi.advanceTimersByTimeAsync(20_000);
			expect(api.getInstalledAgents.mock.calls.length).toBeLessThanOrEqual(calls + 1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("edits, adds and removes profiles", async () => {
		await browserPage.viewport(1200, 800);
		localStorage.setItem("codeAgentsOpen:d1", "1");
		const screen = await mount();
		await screen.getByRole("button", { name: "New profile" }).click();
		expect(onrequest).toHaveBeenLastCalledWith({ kind: "profiles", device, edit: {} });
		await screen.getByRole("button", { name: "Actions for profile quick" }).click();
		await browserPage.getByRole("menuitem", { name: "Remove" }).click();
		await browserPage.getByRole("button", { name: "Remove", exact: true }).click();
		await vi.waitFor(() => expect(api.setDelegateProfiles).toHaveBeenCalled());
		expect(api.setDelegateProfiles.mock.calls[0][1]).toEqual({
			default: null,
			profiles: [{ name: "second", model: "gw/deep" }],
		});
	});
});
