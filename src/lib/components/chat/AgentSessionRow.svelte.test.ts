/**
 * A coding-agent session in the chat's side pane: its facts, its state from the
 * same /code data the card reads, the link into /code, and the /code archive and
 * delete operations behind the row's menu.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import AgentSessionRow from "./AgentSessionRow.svelte";
import DeliverablesPanel from "./DeliverablesPanel.svelte";
import AgentSessionCard from "./AgentSessionCard.svelte";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { clearCodePanelCache } from "#lib/stores/codeTreeCache.svelte.ts";
import { resetCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { agentSessionRemovals } from "#lib/stores/agentSessionRemovals.svelte.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { ChatAgentSession } from "#lib/utils/agentSessions.ts";

const apiMock = vi.hoisted(() => ({
	listDevices: vi.fn(),
	listWorkspaces: vi.fn(),
	listAgents: vi.fn(),
	loadCodeStatus: vi.fn(async () => undefined),
	archiveAgent: vi.fn(),
	deleteAgent: vi.fn(),
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	...apiMock,
}));

const SESSION: ChatAgentSession = {
	deviceId: "d1",
	workspaceId: "w1",
	sessionId: "ses 1",
	title: "Fix the flaky login test",
	device: "Studio laptop",
	workspace: "cerea",
	started: true,
	at: "2026-12-03T10:00:00.000Z",
};

function agent(state: string) {
	return {
		id: "ses 1",
		workspaceId: "w1",
		title: SESSION.title,
		provider: "opencode",
		state,
		updatedAt: "2026-12-03T10:00:00Z",
		modeId: null,
		modelId: null,
	};
}

function machines(devices: Array<{ id: string; online: boolean }>) {
	apiMock.listDevices.mockResolvedValue({
		devices: devices.map((d) => ({ ...d, name: "Studio laptop", status: "paired" })),
	});
}

const data = { codeAgentsEnabled: true };
const mountRow = (enabled = true) =>
	renderWithApp(
		AgentSessionRow,
		{ session: SESSION },
		{ page: { data: { codeAgentsEnabled: enabled } } }
	);

function renderPanel() {
	sidePane.openLibrary();
	return renderWithApp(
		DeliverablesPanel,
		{ items: [], agentSessions: [SESSION] },
		{ page: { route: { id: "/conversation/[id]" }, params: { id: "c1" }, data } }
	);
}

beforeEach(() => {
	clearCodePanelCache();
	resetCodeReauth();
	codeDeviceList.devices = [];
	codeDeviceList.loading = true;
	codeDeviceList.fetchedAt = 0;
	for (const key of Object.keys(agentSessionRemovals)) delete agentSessionRemovals[key];
	Object.values(apiMock).forEach((f) => f.mockReset());
	apiMock.loadCodeStatus.mockResolvedValue(undefined);
	apiMock.listWorkspaces.mockResolvedValue({ workspaces: [] });
	apiMock.listAgents.mockResolvedValue({ agents: [agent("running")] });
	globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ files: [] }))) as never;
});

describe("AgentSessionRow", () => {
	it("shows the title, computer, workspace, tile and state, and opens it in Agents", async () => {
		machines([{ id: "d1", online: true }]);
		const screen = await mountRow();
		await expect.element(screen.getByText(SESSION.title)).toBeVisible();
		await expect
			.element(screen.getByTestId("agent-session-row-route"))
			.toMatchTextContent("Studio laptop › cerea");
		await expect
			.element(screen.getByTestId("artifact-type-icon"))
			.toHaveAttribute("data-tag", "AGENT");
		await expect
			.element(screen.getByTestId("agent-session-row-state"))
			.toMatchTextContent("Working");
		await expect
			.element(screen.getByRole("link", { name: /Open session/ }))
			.toHaveAttribute("href", "/code?device=d1&ws=w1&agent=ses%201");
	});

	it("says Ended when the computer no longer lists the session", async () => {
		machines([{ id: "d1", online: true }]);
		apiMock.listAgents.mockResolvedValue({ agents: [] });
		const screen = await mountRow();
		await expect.element(screen.getByTestId("agent-session-row-state")).toMatchTextContent("Ended");
	});

	it("shows Computer removed and no link or menu when the computer is gone", async () => {
		machines([{ id: "other", online: true }]);
		const screen = await mountRow();
		await expect
			.element(screen.getByTestId("agent-session-row-removed"))
			.toMatchTextContent("Computer removed");
		expect(screen.baseElement.querySelector("a")).toBeNull();
		expect(screen.baseElement.querySelector('[aria-haspopup="menu"]')).toBeNull();
	});

	it("is the record only without /code for this user", async () => {
		const screen = await mountRow(false);
		await expect.element(screen.getByText(SESSION.title)).toBeVisible();
		expect(screen.baseElement.querySelector("a")).toBeNull();
		expect(screen.baseElement.querySelector('[data-testid="agent-session-row-state"]')).toBeNull();
	});
});

describe("Agent sessions section: what the computer confirms", () => {
	it("drops a row the computer's fresh list no longer holds (removed elsewhere)", async () => {
		machines([{ id: "d1", online: true }]);
		apiMock.listAgents.mockResolvedValue({ agents: [] });
		const screen = await renderPanel();
		await expect.element(screen.getByTestId("agent-session-row")).not.toBeInTheDocument();
		expect(agentSessionRemovals["d1:ses 1"]).toBe("gone");
	});

	it("keeps the row, with its state, while its computer is offline", async () => {
		machines([{ id: "d1", online: false }]);
		apiMock.listAgents.mockResolvedValue({ agents: [] });
		const screen = await renderPanel();
		await expect
			.element(screen.getByTestId("agent-session-row-state"))
			.toMatchTextContent("Offline");
		expect(apiMock.listAgents).not.toHaveBeenCalled();
		expect(agentSessionRemovals["d1:ses 1"]).toBeUndefined();
	});

	it("keeps the row when the computer cannot be read", async () => {
		machines([{ id: "d1", online: true }]);
		apiMock.listAgents.mockRejectedValue(new Error("unreachable"));
		const screen = await renderPanel();
		await expect.element(screen.getByTestId("agent-session-row")).toBeVisible();
		await vi.waitFor(() => expect(apiMock.listAgents).toHaveBeenCalled());
		expect(agentSessionRemovals["d1:ses 1"]).toBeUndefined();
	});

	it("keeps a row the computer still lists", async () => {
		machines([{ id: "d1", online: true }]);
		const screen = await renderPanel();
		await expect
			.element(screen.getByTestId("agent-session-row-state"))
			.toMatchTextContent("Working");
		expect(agentSessionRemovals["d1:ses 1"]).toBeUndefined();
	});
});

describe("Background work section: agent sessions", () => {
	async function openMenu(item: "archive" | "delete") {
		machines([{ id: "d1", online: true }]);
		const screen = await renderPanel();
		await expect
			.element(screen.getByTestId("agent-session-row-state"))
			.toMatchTextContent("Working");
		await screen.getByRole("button", { name: /Manage Fix the flaky login test/ }).click();
		await screen.getByTestId(`agent-session-row-${item}`).click();
		return screen;
	}

	it("groups sessions under the Background work heading and drops the empty state", async () => {
		machines([{ id: "d1", online: true }]);
		const screen = await renderPanel();
		await expect
			.element(screen.getByTestId("background-work-heading"))
			.toMatchTextContent("Background work");
		await expect.element(screen.getByText("No files yet")).not.toBeInTheDocument();
	});

	it("archives through the /code operation after the same confirmation", async () => {
		apiMock.archiveAgent.mockResolvedValue({ ok: true });
		const screen = await openMenu("archive");
		await expect.element(screen.getByText(/Archiving a session deletes it for good/)).toBeVisible();
		await screen.getByRole("button", { name: "Archive session" }).click();
		await vi.waitFor(() => expect(apiMock.archiveAgent).toHaveBeenCalledWith("d1", "ses 1"));
		await expect.element(screen.getByTestId("agent-session-row")).not.toBeInTheDocument();
		expect(agentSessionRemovals["d1:ses 1"]).toBe("archived");
	});

	it("deletes through the /code operation and the item disappears", async () => {
		apiMock.deleteAgent.mockResolvedValue({ ok: true });
		const screen = await openMenu("delete");
		await screen.getByRole("button", { name: "Delete session" }).click();
		await vi.waitFor(() => expect(apiMock.deleteAgent).toHaveBeenCalledWith("d1", "ses 1"));
		await expect.element(screen.getByTestId("agent-session-row")).not.toBeInTheDocument();
		expect(agentSessionRemovals["d1:ses 1"]).toBe("deleted");
	});

	it("keeps the item and shows the computer's refusal when it cannot be reached", async () => {
		apiMock.archiveAgent.mockRejectedValue(new Error("Studio laptop is offline"));
		const screen = await openMenu("archive");
		await screen.getByRole("button", { name: "Archive session" }).click();
		await expect.element(screen.getByText("Studio laptop is offline")).toBeVisible();
		expect(agentSessionRemovals["d1:ses 1"]).toBeUndefined();
	});
});

describe("AgentSessionCard after a removal", () => {
	it("reads Archived and offers no link once the session was archived from the panel", async () => {
		agentSessionRemovals["d1:ses 1"] = "archived";
		const screen = await renderWithApp(
			AgentSessionCard,
			{
				update: {
					type: MessageUpdateType.AgentSession,
					action: "started",
					deviceId: "d1",
					workspaceId: "w1",
					sessionId: "ses 1",
					title: SESSION.title,
					labels: { device: "Studio laptop", workspace: "cerea" },
				},
			},
			{ page: { data } }
		);
		await expect
			.element(screen.getByTestId("agent-session-removed"))
			.toMatchTextContent("Archived");
		expect(screen.baseElement.querySelector("a")).toBeNull();
	});

	it("reads No longer on this computer once a fresh list lacks the session", async () => {
		machines([{ id: "d1", online: true }]);
		apiMock.listAgents.mockResolvedValue({ agents: [] });
		const screen = await renderWithApp(
			AgentSessionCard,
			{
				update: {
					type: MessageUpdateType.AgentSession,
					action: "prompted",
					deviceId: "d1",
					workspaceId: "w1",
					sessionId: "ses 1",
					title: SESSION.title,
					labels: { device: "Studio laptop", workspace: "cerea" },
				},
			},
			{ page: { data } }
		);
		await expect
			.element(screen.getByTestId("agent-session-removed"))
			.toMatchTextContent("No longer on this computer");
		expect(screen.baseElement.querySelector("a")).toBeNull();
	});
});
