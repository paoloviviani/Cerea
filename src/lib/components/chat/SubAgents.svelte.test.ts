/**
 * Sub-agents outside their card: the "Helpers" list in In this chat, the side view of one
 * transcript, and the card's way into it. The network is the API client, replaced here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import DeliverablesPanel from "./DeliverablesPanel.svelte";
import SubAgentPane from "./SubAgentPane.svelte";
import SubAgentCard from "./SubAgentCard.svelte";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { exportConversation } from "#lib/stores/exportConversation.ts";
import { collectSubAgents, SUBAGENT_TRANSCRIPTS, type SubAgentRow } from "#lib/utils/subAgents.ts";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { MessageSubAgentUpdate, MessageUpdate } from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import type { SubAgentTranscriptView } from "#lib/types/SubAgentTranscript.ts";

const api = vi.hoisted(() => ({
	listChatTasks: vi.fn(),
	getSubAgentTranscript: vi.fn(),
	moveSubAgentToBackground: vi.fn(),
	listSchedules: vi.fn(),
}));
vi.mock("#lib/backgroundTasksApi.ts", () => ({
	listChatTasks: api.listChatTasks,
	getChatTask: vi.fn(),
	cancelChatTask: vi.fn(),
	getSubAgentTranscript: api.getSubAgentTranscript,
	moveSubAgentToBackground: api.moveSubAgentToBackground,
}));
vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listSchedules: api.listSchedules,
}));

const at = { page: { route: { id: "/conversation/[id]" }, params: { id: "conv1" }, data: {} } };

const card = (over: Partial<MessageSubAgentUpdate> = {}): MessageSubAgentUpdate => ({
	type: MessageUpdateType.SubAgent,
	uuid: "u1",
	title: "Sky colour",
	model: "Test Model",
	status: "running",
	activity: "reading example.org",
	steps: [{ tool: "web_fetch", label: "read example.org", outcome: "error" }],
	...over,
});

const toolResult = (text: string): MessageUpdate => ({
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Result,
	uuid: "u1",
	result: {
		status: ToolResultStatus.Success,
		call: { name: "delegate", parameters: {} },
		outputs: [{ text }],
		display: false,
	},
});

const row = (over: Partial<SubAgentRow> = {}): SubAgentRow => ({
	uuid: "u1",
	title: "Sky colour",
	model: "Test Model",
	phase: "done",
	steps: [{ tool: "web_fetch", label: "read example.org", outcome: "error" }],
	...over,
});

const transcript = (over: Partial<SubAgentTranscriptView> = {}): SubAgentTranscriptView => ({
	messageId: "m1",
	uuid: "u1",
	title: "Sky colour",
	model: "Test Model",
	status: "done",
	entries: [
		{ kind: "asked", text: "Find the colour of the sky." },
		{ kind: "wrote", text: "Looking now." },
		{
			kind: "call",
			id: "c1",
			tool: "web_fetch",
			label: "read example.org",
			args: '{\n  "url": "https://example.org"\n}',
			outcome: "error",
			result: "<img src=x onerror=alert(1)> could not be read",
		},
		{
			kind: "call",
			id: "c2",
			tool: "srv_do",
			label: "call srv_do",
			args: "{}",
			outcome: "ok",
			result: "**not bold**",
		},
	],
	createdAt: new Date(),
	updatedAt: new Date(),
	...over,
});

beforeEach(() => {
	sidePane.reset();
	exportConversation.reset();
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(JSON.stringify({ files: [] }), { status: 200 }))
	);
	api.listChatTasks.mockReset().mockResolvedValue([]);
	api.getSubAgentTranscript.mockReset().mockResolvedValue(transcript());
	api.listSchedules.mockReset().mockResolvedValue({ schedules: [], limit: 20 });
});

afterEach(async () => {
	await unmountRendered();
	vi.unstubAllGlobals();
	sidePane.reset();
	exportConversation.reset();
});

describe("collectSubAgents", () => {
	it("lists every sub-agent on the path, newest first, with how it ended", () => {
		const rows = collectSubAgents(
			[
				{ updates: [card({ status: "done" }), toolResult("Blue.")] },
				{ updates: [card({ uuid: "u2", title: "Second", status: "running" })] },
			],
			false
		);
		expect(rows.map((r) => [r.uuid, r.phase])).toEqual([
			["u2", "stopped"],
			["u1", "done"],
		]);
		expect(rows[1].answer).toBe("Blue.");
	});

	it("reads a running one in the streaming message as working", () => {
		expect(collectSubAgents([{ updates: [card()] }], true)[0].phase).toBe("working");
	});
});

describe("Helpers in In this chat", () => {
	const mount = (subAgents: SubAgentRow[]) => {
		sidePane.openLibrary();
		return renderWithApp(DeliverablesPanel, { items: [], subAgents }, at);
	};

	it("lists them with state, steps and activity, and opens one", async () => {
		const screen = await mount([
			row({ phase: "working", activity: "reading example.org" }),
			row({ uuid: "u2", title: "Old one", phase: "failed" }),
			row({ uuid: "u3", title: "Moved", phase: "background" }),
		]);
		await expect.element(screen.getByTestId("helpers-heading")).toMatchTextContent("Helpers");
		await expect.element(screen.getByText("Working")).toBeVisible();
		await expect.element(screen.getByText("reading example.org")).toBeVisible();
		await expect.element(screen.getByText("Failed")).toBeVisible();
		await expect.element(screen.getByText("Moved")).not.toBeInTheDocument();
		// Sub-agents are content: the empty state does not claim there is nothing.
		await expect.element(screen.getByText("No files yet")).not.toBeInTheDocument();
		await screen.getByRole("button", { name: "Open Old one" }).click();
		expect(sidePane.view).toBe("subAgent");
		expect(sidePane.subAgentUuid).toBe("u2");
	});

	it("puts no 0 on a panel that holds only helpers", async () => {
		const screen = await mount([row()]);
		await expect.element(screen.getByTestId("helpers-heading")).toBeVisible();
		await expect.element(screen.getByText("0", { exact: true })).not.toBeInTheDocument();
		await unmountRendered();
		const empty = await mount([]);
		await expect.element(empty.getByText("0", { exact: true })).toBeVisible();
	});

	it("shows no section when there is none", async () => {
		const screen = await mount([]);
		await expect.element(screen.getByText("No files yet")).toBeVisible();
		await expect.element(screen.getByTestId("helpers-heading")).not.toBeInTheDocument();
	});
});

describe("a sub-agent's side view", () => {
	const mount = (subAgents: SubAgentRow[], pollMs = 50) => {
		sidePane.openSubAgent("u1");
		return renderWithApp(SubAgentPane, { subAgents, pollMs }, at);
	};

	it("shows what it was asked, wrote and called, with the reason of a failure at once", async () => {
		const screen = await mount([row()]);
		await expect.element(screen.getByText("Find the colour of the sky.")).toBeVisible();
		await expect.element(screen.getByText("Looking now.")).toBeVisible();
		await expect
			.element(screen.getByTestId("transcript-reason"))
			.toMatchTextContent("<img src=x onerror=alert(1)> could not be read");
		// Tool output is text: no element is made of it.
		expect(document.querySelector('[data-testid="subagent-pane"] img')).toBeNull();
		await expect.element(screen.getByTestId("transcript-arguments")).not.toBeInTheDocument();
		await expect.element(screen.getByTestId("subagent-pane-state")).toMatchTextContent("Done");
		expect(api.getSubAgentTranscript).toHaveBeenCalledWith("conv1", "u1");
	});

	it("opens a call's arguments and result on demand, as plain text", async () => {
		const screen = await mount([row()]);
		const button = screen.getByRole("button", { name: /call srv_do/ });
		await expect.element(button).toHaveAttribute("aria-expanded", "false");
		await button.click();
		await expect.element(button).toHaveAttribute("aria-expanded", "true");
		await expect
			.element(screen.getByTestId("transcript-result"))
			.toMatchTextContent("**not bold**");
		await expect.element(screen.getByTestId("transcript-arguments")).toBeVisible();
	});

	it("reads again while it works, keeping what is open", async () => {
		const screen = await mount([row({ phase: "working" })]);
		await screen.getByRole("button", { name: /call srv_do/ }).click();
		api.getSubAgentTranscript.mockResolvedValue(
			transcript({
				entries: [...transcript().entries, { kind: "wrote", text: "A later thought." }],
			})
		);
		await expect.element(screen.getByText("A later thought.")).toBeVisible();
		await expect
			.element(screen.getByRole("button", { name: /call srv_do/ }))
			.toHaveAttribute("aria-expanded", "true");
	});

	it("stops reading once it has ended", async () => {
		await mount([row()]);
		await vi.waitFor(() => expect(api.getSubAgentTranscript).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(api.getSubAgentTranscript).toHaveBeenCalledTimes(1);
	});

	it("tries a failed read again a few times, then leaves it", async () => {
		api.getSubAgentTranscript.mockRejectedValueOnce(new Error("offline"));
		const screen = await mount([row()]);
		await expect.element(screen.getByText("Find the colour of the sky.")).toBeVisible();
		expect(api.getSubAgentTranscript).toHaveBeenCalledTimes(2);

		await unmountRendered();
		sidePane.reset();
		api.getSubAgentTranscript.mockReset().mockRejectedValue(new Error("offline"));
		await mount([row()]);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(api.getSubAgentTranscript).toHaveBeenCalledTimes(4);
	});

	it("says what it holds when it reads again, and keeps it when nothing is newer", async () => {
		const first = transcript({ status: "running" });
		api.getSubAgentTranscript.mockResolvedValueOnce(first).mockResolvedValue("unchanged");
		const screen = await mount([row({ phase: "working" })]);
		await vi.waitFor(() =>
			expect(api.getSubAgentTranscript).toHaveBeenLastCalledWith("conv1", "u1", first.updatedAt)
		);
		await expect.element(screen.getByText("Find the colour of the sky.")).toBeVisible();
	});

	it("shows the steps and answer the message has when no transcript was kept", async () => {
		api.getSubAgentTranscript.mockResolvedValue(null);
		const screen = await mount([row({ answer: "It is blue." })]);
		await expect
			.element(screen.getByTestId("subagent-not-kept"))
			.toMatchTextContent("The full transcript was not kept.");
		await expect.element(screen.getByTestId("subagent-pane-steps")).toMatchTextContent("Failed");
		await expect
			.element(screen.getByTestId("subagent-pane-answer"))
			.toMatchTextContent("It is blue.");
	});

	it("does not say it was not kept while it is still working", async () => {
		api.getSubAgentTranscript.mockResolvedValue(null);
		const screen = await mount([row({ phase: "working" })]);
		await expect.element(screen.getByTestId("subagent-pane-steps")).toBeVisible();
		await expect.element(screen.getByTestId("subagent-not-kept")).not.toBeInTheDocument();
	});

	it("goes back to the list", async () => {
		const screen = await mount([row()]);
		await screen.getByRole("button", { name: "Back to the list" }).click();
		expect(sidePane.view).toBe("library");
	});
});

describe("the card's way into the transcript", () => {
	const mount = (update: MessageSubAgentUpdate, owner = true) =>
		renderWithApp(
			SubAgentCard,
			{ update, loading: true },
			{ ...at, context: new Map(owner ? [[SUBAGENT_TRANSCRIPTS, true]] : []) }
		);

	for (const status of ["running", "waiting", "done", "failed", "stopped"] as const) {
		it(`opens it while ${status}, apart from the header button`, async () => {
			const screen = await mount(card({ status }));
			const open = screen.getByRole("button", { name: "Open the transcript of Sky colour" });
			await expect.element(open).toBeVisible();
			expect(open.element().parentElement?.closest("button")).toBeNull();
			await open.click();
			expect(sidePane.view).toBe("subAgent");
			expect(sidePane.subAgentUuid).toBe("u1");
		});
	}

	it("opens the In this chat list for one moved to the background", async () => {
		const screen = await mount(card({ status: "background" }));
		await screen.getByTestId("subagent-open-transcript").click();
		expect(sidePane.view).toBe("library");
	});

	it("offers none away from the owner's chat", async () => {
		const screen = await mount(card(), false);
		await expect.element(screen.getByTestId("subagent-card")).toBeVisible();
		await expect.element(screen.getByTestId("subagent-open-transcript")).not.toBeInTheDocument();
	});
});
