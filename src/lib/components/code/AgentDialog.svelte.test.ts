import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import AgentDialog from "./AgentDialog.svelte";

const api = vi.hoisted(() => ({
	listProviders: vi.fn(),
	createAgent: vi.fn(),
	setPermissionMode: vi.fn(),
	getAutoApproval: vi.fn<() => Promise<unknown>>(async () => ({ available: false, perClass: {} })),
	listProviderModels: vi.fn(),
	setAgentModel: vi.fn(),
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	...api,
}));

const workspace = { id: "w1", path: "/home/me/project", name: "project" } as never;

function mount(oncreated: () => void = () => {}) {
	return renderWithApp(AgentDialog, {
		deviceId: "d1",
		workspace,
		onclose: () => {},
		oncreated,
	});
}

describe("AgentDialog backend choice", () => {
	beforeEach(() => {
		api.listProviders.mockReset();
		api.createAgent.mockReset();
	});

	it("names the machine's one backend instead of offering a one-item list", async () => {
		api.listProviders.mockResolvedValue({ providers: [{ id: "opencode", available: true }] });
		const screen = await mount();
		await expect
			.element(screen.getByTestId("agent-backend"))
			.toMatchTextContent("Runs on opencode");
		expect(screen.getByLabelText("Provider").elements()).toHaveLength(0);
	});

	it("offers the choice when the machine runs more than one backend", async () => {
		api.listProviders.mockResolvedValue({
			providers: [
				{ id: "opencode", available: true },
				{ id: "acp:claude", available: true },
			],
		});
		const screen = await mount();
		await expect.element(screen.getByLabelText("Provider")).toBeVisible();
		expect(screen.getByTestId("agent-backend").elements()).toHaveLength(0);
	});
});

describe("AgentDialog new session", () => {
	beforeEach(() => {
		api.listProviders.mockReset();
		api.createAgent.mockReset();
		api.setPermissionMode.mockReset();
		api.listProviders.mockResolvedValue({ providers: [{ id: "opencode", available: true }] });
		api.createAgent.mockResolvedValue({ agent: { id: "a1" } });
		api.setPermissionMode.mockResolvedValue({ ok: true });
		api.getAutoApproval.mockResolvedValue({
			available: false,
			perClass: {},
			sessionStart: { step: "ask", modelId: null },
		});
		api.listProviderModels.mockResolvedValue({ models: [] });
		api.setAgentModel.mockReset();
		api.setAgentModel.mockResolvedValue({ ok: true });
	});

	it("says session, not agent", async () => {
		const screen = await mount();
		await expect.element(screen.getByRole("heading", { name: "New session" })).toBeVisible();
		await expect.element(screen.getByRole("button", { name: "Start session" })).toBeVisible();
		expect(document.body.textContent).not.toMatch(/New agent|Create agent/);
	});

	it("offers Plan, Ask, Auto and Allow", async () => {
		const screen = await mount();
		for (const name of ["Plan", "Ask", "Auto", "Allow"]) {
			await expect.element(screen.getByRole("button", { name, exact: true })).toBeVisible();
		}
	});

	it("starts an Ask session on the build agent without touching its permission word", async () => {
		const screen = await mount();
		await screen.getByRole("button", { name: "Ask", exact: true }).click();
		await screen.getByRole("button", { name: "Start session" }).click();
		await vi.waitFor(() => expect(api.createAgent).toHaveBeenCalled());
		expect(api.createAgent.mock.calls[0][1]).toMatchObject({ posture: "build" });
		expect(api.setPermissionMode).not.toHaveBeenCalled();
	});

	it("sets Auto and Allow on the new session", async () => {
		const onCreated = vi.fn();
		const screen = await mount(onCreated);
		await screen.getByRole("button", { name: "Auto", exact: true }).click();
		await screen.getByRole("button", { name: "Start session" }).click();
		await vi.waitFor(() => expect(onCreated).toHaveBeenCalled());
		expect(api.setPermissionMode).toHaveBeenCalledWith("d1", "a1", "ask", { auto: true });
	});

	it("sets Plan as the session's step, not only its agent", async () => {
		const onCreated = vi.fn();
		const screen = await mount(onCreated);
		await screen.getByRole("button", { name: "Plan", exact: true }).click();
		await screen.getByRole("button", { name: "Start session" }).click();
		await vi.waitFor(() => expect(onCreated).toHaveBeenCalled());
		expect(api.createAgent.mock.calls[0][1]).toMatchObject({ posture: "plan" });
		expect(api.setPermissionMode).toHaveBeenCalledWith("d1", "a1", "deny", { auto: false });
	});

	it("preselects Begin in and Model from the user's defaults, and they can still be changed", async () => {
		api.getAutoApproval.mockResolvedValue({
			available: true,
			perClass: {},
			sessionStart: { step: "auto", modelId: "pystino/beta" },
		});
		api.listProviderModels.mockResolvedValue({
			models: [
				{ id: "pystino/alpha", label: "Alpha", isDefault: true },
				{ id: "pystino/beta", label: "Beta" },
			],
		});
		const onCreated = vi.fn();
		const screen = await mount(onCreated);
		await expect
			.element(screen.getByRole("button", { name: "Auto", exact: true }))
			.toHaveAttribute("aria-pressed", "true");
		await expect.element(screen.getByTestId("agent-model")).toHaveValue("pystino/beta");
		await screen.getByRole("button", { name: "Start session" }).click();
		await vi.waitFor(() => expect(onCreated).toHaveBeenCalled());
		expect(api.setPermissionMode).toHaveBeenCalledWith("d1", "a1", "ask", { auto: true });
		expect(api.setAgentModel).toHaveBeenCalledWith("d1", "a1", "pystino/beta");
	});

	it("starts on Ask and the computer's default when the user set nothing", async () => {
		api.listProviderModels.mockResolvedValue({
			models: [{ id: "pystino/alpha", label: "Alpha", isDefault: true }],
		});
		const screen = await mount();
		await expect
			.element(screen.getByRole("button", { name: "Ask", exact: true }))
			.toHaveAttribute("aria-pressed", "true");
		await expect.element(screen.getByTestId("agent-model")).toHaveValue("");
		await screen.getByRole("button", { name: "Start session" }).click();
		await vi.waitFor(() => expect(api.createAgent).toHaveBeenCalled());
		expect(api.setAgentModel).not.toHaveBeenCalled();
	});

	it("preselects the computer's id for a default saved as the gateway's bare id", async () => {
		api.getAutoApproval.mockResolvedValue({
			available: false,
			perClass: {},
			sessionStart: { step: "ask", modelId: "beta" },
		});
		api.listProviderModels.mockResolvedValue({
			models: [
				{ id: "pystino/alpha", label: "Alpha", isDefault: true },
				{ id: "pystino/beta", label: "Beta" },
			],
		});
		const screen = await mount();
		await expect.element(screen.getByTestId("agent-model")).toHaveValue("pystino/beta");
		expect(screen.getByTestId("agent-model-note").elements()).toHaveLength(0);
	});

	it("says so when the default model is not on this computer, and uses its own", async () => {
		api.getAutoApproval.mockResolvedValue({
			available: true,
			perClass: {},
			sessionStart: { step: "deny", modelId: "pystino/missing" },
		});
		api.listProviderModels.mockResolvedValue({
			models: [{ id: "pystino/alpha", label: "Alpha", isDefault: true }],
		});
		const screen = await mount();
		await expect.element(screen.getByTestId("agent-model-note")).toBeVisible();
		await expect.element(screen.getByTestId("agent-model")).toHaveValue("");
		await expect
			.element(screen.getByRole("button", { name: "Plan", exact: true }))
			.toHaveAttribute("aria-pressed", "true");
	});

	it("accepts interactive opencode plugins and sends them on create", async () => {
		const screen = await mount();
		await screen.getByTestId("agent-plugins-input").fill("opencode-helicone-session, @acme/plugin");
		await screen.getByTestId("agent-plugins-add").click();
		await expect
			.element(screen.getByTestId("agent-plugins-list"))
			.toMatchTextContent("opencode-helicone-session");
		await screen.getByRole("button", { name: "Start session" }).click();
		await vi.waitFor(() => expect(api.createAgent).toHaveBeenCalled());
		expect(api.createAgent.mock.calls[0][1]).toMatchObject({
			plugins: ["opencode-helicone-session", "@acme/plugin"],
		});
	});
});

describe("AgentDialog refused create", () => {
	it("keeps the reason on screen until the user tries again", async () => {
		api.listProviders.mockResolvedValue({ providers: [{ id: "opencode", available: true }] });
		api.createAgent.mockReset();
		api.createAgent.mockRejectedValueOnce(new Error("The computer refused it."));
		api.createAgent.mockReturnValue(new Promise(() => {}));
		const screen = await mount();
		await screen.getByRole("button", { name: "Start session" }).click();
		await expect.element(screen.getByText("The computer refused it.")).toBeVisible();
		await screen.getByRole("button", { name: "Ask", exact: true }).click();
		await expect.element(screen.getByText("The computer refused it.")).toBeVisible();
		await screen.getByRole("button", { name: "Start session" }).click();
		await vi.waitFor(() =>
			expect(screen.getByText("The computer refused it.").elements()).toHaveLength(0)
		);
	});
});
