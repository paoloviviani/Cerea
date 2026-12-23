/**
 * The session card a conversation keeps for `agent_start` / `agent_send`
 * (ADR 0106 §4): rendered from the stored update, live state from the /code
 * client data. The machine side is a fake; what is under test is which state
 * and which line the card draws, and where the link goes.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import AgentSessionCard from "./AgentSessionCard.svelte";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { clearCodePanelCache } from "#lib/stores/codeTreeCache.svelte.ts";
import { resetCodeReauth, flagCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { MessageUpdateType, type MessageAgentSessionUpdate } from "#lib/types/MessageUpdate.ts";

const apiMock = vi.hoisted(() => ({
	listDevices: vi.fn(),
	listWorkspaces: vi.fn(),
	listAgents: vi.fn(),
	loadCodeStatus: vi.fn(async () => undefined),
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	...apiMock,
}));

function update(over: Partial<MessageAgentSessionUpdate> = {}): MessageAgentSessionUpdate {
	return {
		type: MessageUpdateType.AgentSession,
		action: "started",
		deviceId: "d1",
		workspaceId: "w1",
		sessionId: "ses 1",
		title: "Fix the flaky login test",
		labels: { device: "Studio laptop", workspace: "cerea" },
		...over,
	};
}

function session(state: string) {
	return {
		id: "ses 1",
		workspaceId: "w1",
		title: "Fix the flaky login test",
		provider: "opencode",
		state,
		updatedAt: "2026-11-04T10:00:00Z",
		modeId: null,
		modelId: null,
	};
}

function machine(online = true) {
	apiMock.listDevices.mockResolvedValue({
		devices: [{ id: "d1", name: "Studio laptop", status: "paired", online }],
	});
}

function mount(over: Partial<MessageAgentSessionUpdate> = {}, enabled = true) {
	return renderWithApp(
		AgentSessionCard,
		{ update: update(over) },
		{ page: { data: { codeAgentsEnabled: enabled } } }
	);
}

beforeEach(() => {
	clearCodePanelCache();
	resetCodeReauth();
	codeDeviceList.devices = [];
	codeDeviceList.loading = true;
	codeDeviceList.fetchedAt = 0;
	apiMock.listDevices.mockReset();
	apiMock.listWorkspaces.mockReset().mockResolvedValue({ workspaces: [] });
	apiMock.listAgents.mockReset().mockResolvedValue({ agents: [session("idle")] });
});

describe("AgentSessionCard", () => {
	it("names the session, the machine and workspace, and links to it in Agents", async () => {
		machine();
		const screen = await mount();
		await expect.element(screen.getByText("Fix the flaky login test")).toBeVisible();
		await expect
			.element(screen.getByTestId("agent-session-route"))
			.toMatchTextContent("Started · Studio laptop › cerea");
		const link = screen.getByRole("link", { name: "Open Fix the flaky login test in Agents" });
		await expect.element(link).toHaveAttribute("href", "/code?device=d1&ws=w1&agent=ses%201");
		await expect.element(screen.getByRole("link")).toMatchTextContent("Open in Agents");
	});

	it("says prompted for a message sent to an existing session", async () => {
		machine();
		const screen = await mount({ action: "prompted" });
		await expect
			.element(screen.getByTestId("agent-session-route"))
			.toMatchTextContent("Prompted · Studio laptop › cerea");
	});

	it.each([
		["running", "working", "Working"],
		["waiting-permission", "needs-you", "Needs you"],
		["error", "error", "Failed"],
		["idle", "idle", "Idle"],
	])("shows the live state: session %s reads %s", async (turn, state, label) => {
		machine();
		apiMock.listAgents.mockResolvedValue({ agents: [session(turn)] });
		const screen = await mount();
		await expect.element(screen.getByTestId("agent-session-state")).toMatchTextContent(label);
		await expect
			.element(screen.getByTestId("agent-session-card"))
			.toHaveAttribute("data-state", state);
	});

	it("shows a plain offline line when the machine is offline", async () => {
		machine(false);
		const screen = await mount();
		await expect.element(screen.getByTestId("agent-session-state")).toMatchTextContent("Offline");
		await expect
			.element(screen.getByTestId("agent-session-offline"))
			.toMatchTextContent("Studio laptop is offline.");
		// The record still reads, and the session is still where it was.
		await expect.element(screen.getByText("Fix the flaky login test")).toBeVisible();
		expect(apiMock.listAgents).not.toHaveBeenCalled();
	});

	it("says so when the session is no longer on the machine", async () => {
		machine();
		apiMock.listAgents.mockResolvedValue({ agents: [] });
		const screen = await mount();
		await expect
			.element(screen.getByTestId("agent-session-removed"))
			.toMatchTextContent("No longer on this computer");
	});

	it("shows the compact sign-in card instead of a state when the sign-in is stale", async () => {
		machine();
		flagCodeReauth();
		const screen = await mount();
		await expect.element(screen.getByTestId("code-reauth-card")).toBeVisible();
		expect(screen.baseElement.querySelector('[data-testid="agent-session-state"]')).toBeNull();
		expect(screen.baseElement.querySelector("a[href*='/code?device']")).toBeNull();
		expect(apiMock.listAgents).not.toHaveBeenCalled();
	});

	it("is the record only, with no state and no link, where /code is not enabled", async () => {
		machine();
		const screen = await mount({}, false);
		await expect.element(screen.getByText("Fix the flaky login test")).toBeVisible();
		expect(screen.baseElement.querySelector('[data-testid="agent-session-state"]')).toBeNull();
		expect(screen.baseElement.querySelector("a")).toBeNull();
		expect(apiMock.listDevices).not.toHaveBeenCalled();
	});

	it("is a labelled region, so a screen reader can find the session", async () => {
		machine();
		const screen = await mount();
		await expect
			.element(screen.getByRole("region", { name: "Session: Fix the flaky login test" }))
			.toBeVisible();
	});

	it("says, once and in one line, that the chat cannot pick itself up without the sign-in, and how to allow it", async () => {
		machine();
		const screen = await mount({ wake: "needs-access" });
		await expect.element(screen.getByTestId("agent-session-wake")).toBeVisible();
		await expect.element(screen.getByTestId("agent-session-wake-sign-in")).toBeVisible();
		expect(
			screen.baseElement
				.querySelector('[data-testid="agent-session-wake-sign-in"]')
				?.getAttribute("href")
		).toContain("/login?next=");
	});

	it("says a chat that picked itself up the most times this hour only told the user this time", async () => {
		machine();
		const screen = await mount({ action: "ended", wake: "paused" });
		await expect.element(screen.getByTestId("agent-session-wake")).toBeVisible();
		await expect.element(screen.getByText(/Ended · Studio laptop › cerea/)).toBeVisible();
		expect(
			screen.baseElement.querySelector('[data-testid="agent-session-wake-sign-in"]')
		).toBeNull();
	});

	it("draws no wake line on an ordinary card", async () => {
		machine();
		const screen = await mount();
		await expect.element(screen.getByText("Fix the flaky login test")).toBeVisible();
		expect(screen.baseElement.querySelector('[data-testid="agent-session-wake"]')).toBeNull();
	});

	it("reads deleted, with no link, from the chat's own delete, and so does the earlier card", async () => {
		machine();
		const earlier = await mount({ sessionId: "ses 9" });
		const deleted = await mount({ sessionId: "ses 9", action: "deleted" });
		await expect
			.element(deleted.getByTestId("agent-session-route").last())
			.toMatchTextContent("Deleted · Studio laptop › cerea");
		await expect
			.element(earlier.getByTestId("agent-session-removed").first())
			.toMatchTextContent("Deleted");
		await expect.element(earlier.getByRole("link")).not.toBeInTheDocument();
	});
});
