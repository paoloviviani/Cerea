/**
 * Sub-agents outside their card: the "Helpers" list in In this chat, the side view of one
 * transcript, and the card's way into it. The network is the API client, replaced here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
	renderWithApp,
	unmountRendered,
	setPage,
} from "#lib/components/__tests__/renderWithApp.ts";
import { settled } from "#lib/components/__tests__/settled.ts";
import DeliverablesPanel from "./DeliverablesPanel.svelte";
import SubAgentPane from "./SubAgentPane.svelte";
import SubAgentCard from "./SubAgentCard.svelte";
import { subAgentMarks } from "#lib/stores/subAgentMarks.svelte.ts";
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
	archiveSubAgent: vi.fn(),
	deleteSubAgent: vi.fn(),
}));
vi.mock("#lib/backgroundTasksApi.ts", () => ({
	listChatTasks: api.listChatTasks,
	getChatTask: vi.fn(),
	cancelChatTask: vi.fn(),
	getSubAgentTranscript: api.getSubAgentTranscript,
	moveSubAgentToBackground: api.moveSubAgentToBackground,
	archiveSubAgent: api.archiveSubAgent,
	deleteSubAgent: api.deleteSubAgent,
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
		await expect.element(screen.getByTestId("completed-toggle")).toBeVisible();
		await expect.element(screen.getByText("No files yet")).not.toBeInTheDocument();
		await expect.element(screen.getByText("0", { exact: true })).not.toBeInTheDocument();
		await unmountRendered();
		const empty = await mount([]);
		await expect.element(empty.getByText("0", { exact: true })).toBeVisible();
	});

	it("folds the ones that are done under Completed, and keeps the others in view", async () => {
		const screen = await mount([
			row({ uuid: "u1", title: "Done one", phase: "done" }),
			row({ uuid: "u2", title: "Working one", phase: "working" }),
			row({ uuid: "u3", title: "Waiting one", phase: "waiting" }),
			row({ uuid: "u4", title: "Failed one", phase: "failed" }),
			row({ uuid: "u5", title: "Stopped one", phase: "stopped" }),
		]);
		const toggle = screen.getByRole("button", { name: "Completed (1)" });
		await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByTestId("subagent-row").elements()).toHaveLength(4);
		await expect.element(screen.getByText("Done one")).not.toBeInTheDocument();
		await toggle.click();
		await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
		const entries = screen.getByTestId("completed-entries");
		await expect.element(entries).toMatchTextContent("Done one");
		expect(entries.getByTestId("subagent-row").elements()).toHaveLength(1);
		await entries.getByRole("button", { name: "Open Done one" }).click();
		expect(sidePane.subAgentUuid).toBe("u1");
		// Back on the list, it is as the user left it.
		sidePane.openLibrary();
		await expect.element(screen.getByTestId("completed-entries")).toBeVisible();
	});

	it("closes Completed again when another chat opens", async () => {
		const screen = await mount([row()]);
		await screen.getByRole("button", { name: "Completed (1)" }).click();
		await expect.element(screen.getByTestId("completed-entries")).toBeVisible();
		setPage({ ...at.page, params: { id: "conv2" } });
		await expect.element(screen.getByTestId("completed-entries")).not.toBeInTheDocument();
		await expect.element(screen.getByTestId("completed-toggle")).toBeVisible();
	});

	it("shows no section when there is none", async () => {
		const screen = await mount([]);
		await expect.element(screen.getByTestId("completed-toggle")).not.toBeInTheDocument();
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

describe("archiving and deleting a helper", () => {
	const list = async (subAgents: SubAgentRow[]) => {
		sidePane.openLibrary();
		const screen = await renderWithApp(DeliverablesPanel, { items: [], subAgents }, at);
		await settled();
		return screen;
	};

	beforeEach(() => {
		subAgentMarks.set();
		api.listChatTasks.mockReset().mockResolvedValue([]);
		api.listSchedules.mockReset().mockResolvedValue({ schedules: [], limit: 20 });
		api.archiveSubAgent.mockReset().mockResolvedValue("ok");
		api.deleteSubAgent.mockReset().mockResolvedValue("ok");
	});
	afterEach(() => subAgentMarks.set());

	it("has no menu while the helper works or waits for an answer", async () => {
		const screen = await list([
			row({ uuid: "u1", phase: "working" }),
			row({ uuid: "u2", title: "Waiting one", phase: "waiting" }),
			row({ uuid: "u3", title: "Finished one", phase: "failed" }),
		]);
		await expect
			.element(screen.getByRole("button", { name: "Manage Finished one" }))
			.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^Manage/ }).elements()).toHaveLength(1);
		screen.unmount();
	});

	it("archives without asking, lists it under Archived, and brings it back", async () => {
		const screen = await list([row()]);
		await screen.getByRole("button", { name: "Completed (1)" }).click();
		await screen.getByRole("button", { name: "Manage Sky colour" }).click();
		await screen.getByTestId("entry-archive").click();
		expect(api.archiveSubAgent).toHaveBeenCalledWith("conv1", "u1", true);
		await expect.element(screen.getByTestId("completed-toggle")).not.toBeInTheDocument();
		await expect.element(screen.getByTestId("subagent-row")).not.toBeInTheDocument();

		await screen.getByRole("button", { name: "Archived (1)" }).click();
		await screen.getByRole("button", { name: "Manage Sky colour" }).click();
		await screen.getByRole("menuitem", { name: "Unarchive" }).click();
		expect(api.archiveSubAgent).toHaveBeenLastCalledWith("conv1", "u1", false);
		await expect.element(screen.getByRole("button", { name: "Completed (1)" })).toBeInTheDocument();
		await expect.element(screen.getByTestId("archived-toggle")).not.toBeInTheDocument();
		screen.unmount();
	});

	it("keeps the row and says so when archiving fails", async () => {
		api.archiveSubAgent.mockRejectedValue(new Error("status 500"));
		const screen = await list([row()]);
		await screen.getByRole("button", { name: "Completed (1)" }).click();
		await screen.getByRole("button", { name: "Manage Sky colour" }).click();
		await screen.getByTestId("entry-archive").click();
		await expect.element(screen.getByRole("alert")).toMatchTextContent("could not be changed");
		await expect.element(screen.getByTestId("subagent-row")).toBeInTheDocument();
		screen.unmount();
	});

	it("deletes only after the question, and keeps a refusal in the dialog", async () => {
		api.deleteSubAgent.mockResolvedValueOnce("busy");
		const screen = await list([row()]);
		await screen.getByRole("button", { name: "Completed (1)" }).click();
		await screen.getByRole("button", { name: "Manage Sky colour" }).click();
		await screen.getByTestId("entry-delete").click();
		expect(api.deleteSubAgent).not.toHaveBeenCalled();
		const confirm = screen.getByRole("button", { name: "Delete helper" });
		await confirm.click();
		await expect.element(screen.getByText(/It is still working/)).toBeVisible();
		await expect.element(screen.getByTestId("subagent-row")).toBeInTheDocument();
		await confirm.click();
		await expect.element(screen.getByTestId("subagent-row")).not.toBeInTheDocument();
		await expect.element(screen.getByTestId("archived-toggle")).not.toBeInTheDocument();
		expect(subAgentMarks.isDeleted("u1")).toBe(true);
		screen.unmount();
	});

	it("a deleted helper's card says so, and its side view shows only what the chat keeps", async () => {
		api.getSubAgentTranscript.mockReset().mockResolvedValue(transcript());
		sidePane.openSubAgent("u1");
		const pane = await renderWithApp(SubAgentPane, { subAgents: [row({ answer: "Blue." })] }, at);
		await expect.element(pane.getByText("Looking now.")).toBeVisible();
		// Deleted from the list, then back to the view that had read it.
		sidePane.openLibrary();
		await expect.element(pane.getByTestId("subagent-pane")).not.toBeInTheDocument();
		subAgentMarks.markDeleted("u1");
		sidePane.openSubAgent("u1");
		await expect
			.element(pane.getByTestId("subagent-not-kept"))
			.toMatchTextContent("The full transcript was deleted");
		await expect.element(pane.getByText("Looking now.")).not.toBeInTheDocument();
		await expect.element(pane.getByTestId("subagent-pane-answer")).toMatchTextContent("Blue.");
		pane.unmount();

		const screen = await renderWithApp(
			SubAgentCard,
			{ update: card({ status: "done" }) },
			{ ...at, context: new Map([[SUBAGENT_TRANSCRIPTS, true]]) }
		);
		await expect
			.element(screen.getByTestId("subagent-transcript-deleted"))
			.toMatchTextContent("Transcript deleted");
		await expect.element(screen.getByTestId("subagent-open-transcript")).not.toBeInTheDocument();
		screen.unmount();
	});

	it("a helper deleted while its side view is open takes the transcript off the screen", async () => {
		api.getSubAgentTranscript.mockReset().mockResolvedValue(transcript());
		sidePane.openSubAgent("u2");
		const pane = await renderWithApp(
			SubAgentPane,
			{ subAgents: [row({ uuid: "u2", answer: "Blue." })] },
			at
		);
		await expect.element(pane.getByText("Looking now.")).toBeVisible();
		subAgentMarks.markDeleted("u2");
		await expect
			.element(pane.getByTestId("subagent-not-kept"))
			.toMatchTextContent("The full transcript was deleted");
		await expect.element(pane.getByText("Looking now.")).not.toBeInTheDocument();
		pane.unmount();
	});

	it("a read that fails after the helper was deleted reports no failure", async () => {
		let fail: (err: Error) => void = () => {};
		api.getSubAgentTranscript.mockReset().mockReturnValue(
			new Promise((_, reject) => {
				fail = reject;
			})
		);
		sidePane.openSubAgent("u3");
		const pane = await renderWithApp(SubAgentPane, { subAgents: [row({ uuid: "u3" })] }, at);
		await vi.waitFor(() => expect(api.getSubAgentTranscript).toHaveBeenCalled());
		subAgentMarks.markDeleted("u3");
		await expect.element(pane.getByTestId("subagent-not-kept")).toBeInTheDocument();
		fail(new Error("status 404"));
		await new Promise((r) => setTimeout(r, 50));
		expect(pane.getByTestId("subagent-pane").element().textContent).not.toContain(
			"could not be loaded"
		);
		pane.unmount();
	});
});
