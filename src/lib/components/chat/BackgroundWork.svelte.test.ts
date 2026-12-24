/**
 * The chat's Background work (ADR 0143) in the side pane: tasks with their states, progress and
 * Open / Resume / Cancel, the chat's schedules beside them, and the side view of a task's thread.
 * The network is the API client, replaced here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { settled } from "#lib/components/__tests__/settled.ts";
import DeliverablesPanel from "./DeliverablesPanel.svelte";
import BackgroundTaskPane from "./BackgroundTaskPane.svelte";
import BackgroundTaskRow from "./BackgroundTaskRow.svelte";
import { subAgentMarks } from "#lib/stores/subAgentMarks.svelte.ts";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { loading } from "#lib/stores/loading.ts";
import { exportConversation } from "#lib/stores/exportConversation.ts";
import type { BackgroundTaskDetail, BackgroundTaskView } from "#lib/types/BackgroundTask.ts";
import type { ScheduleView } from "#lib/types/Schedule.ts";

const api = vi.hoisted(() => ({
	listChatTasks: vi.fn(),
	getChatTask: vi.fn(),
	cancelChatTask: vi.fn(),
	listSchedules: vi.fn(),
	archiveChatTask: vi.fn(),
	deleteChatTask: vi.fn(),
}));
vi.mock("#lib/backgroundTasksApi.ts", () => ({
	listChatTasks: api.listChatTasks,
	getChatTask: api.getChatTask,
	cancelChatTask: api.cancelChatTask,
	archiveChatTask: api.archiveChatTask,
	deleteChatTask: api.deleteChatTask,
}));
vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listSchedules: api.listSchedules,
}));

const view = (over: Partial<BackgroundTaskView> = {}): BackgroundTaskView => ({
	id: "t1",
	conversationId: "conv123456",
	title: "Sky colour",
	state: "running",
	runs: 1,
	progress: { steps: 3, activity: "reading example.org/sky" },
	createdAt: "2026-12-16T10:00:00.000Z",
	updatedAt: "2026-12-16T10:01:00.000Z",
	...over,
});

const schedule = (over: Partial<ScheduleView> = {}): ScheduleView =>
	({
		id: "s1",
		kind: "chat",
		name: "Friday report",
		target: { conversationId: "conv123456", mode: "continue" },
		targetLabel: "",
		prompt: "Send the report",
		recurrence: { type: "weekly", day: 5, at: "16:00" },
		timezone: "UTC",
		enabled: true,
		nextRunAt: new Date("2026-12-18T16:00:00Z"),
		firedCount: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
		...over,
	}) as ScheduleView;

const mount = async (onsend?: (text: string) => boolean) => {
	sidePane.openLibrary();
	const screen = await renderWithApp(
		DeliverablesPanel,
		{ items: [], onsend },
		{ page: { route: { id: "/conversation/[id]" }, params: { id: "conv123456" }, data: {} } }
	);
	await settled();
	return screen;
};

beforeEach(() => {
	sidePane.reset();
	exportConversation.reset();
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(JSON.stringify({ files: [] }), { status: 200 }))
	);
	api.listChatTasks.mockReset().mockResolvedValue([]);
	api.getChatTask.mockReset();
	api.cancelChatTask.mockReset().mockResolvedValue(view({ state: "cancelled" }));
	api.listSchedules.mockReset().mockResolvedValue({ schedules: [], limit: 20 });
});

afterEach(() => {
	vi.unstubAllGlobals();
	sidePane.reset();
	exportConversation.reset();
});

describe("Background work in In this chat", () => {
	it("lists the chat's tasks with their state and progress, and its schedules", async () => {
		api.listChatTasks.mockResolvedValue([
			view(),
			view({ id: "t2", title: "Old read", state: "done", progress: { steps: 12 }, runs: 2 }),
		]);
		api.listSchedules.mockResolvedValue({
			schedules: [
				schedule(),
				schedule({ id: "s2", name: "Another chat's", target: { conversationId: "other" } }),
				schedule({ id: "s3", name: "A coding one", kind: "agent", target: {} }),
			],
			limit: 20,
		});
		const screen = await mount();
		await expect
			.element(screen.getByTestId("background-work-heading"))
			.toMatchTextContent("Background work");
		const rows = screen.getByTestId("background-task-row");
		await expect.element(rows.first()).toHaveAttribute("data-state", "running");
		await expect.element(screen.getByText("Working")).toBeVisible();
		await expect.element(screen.getByText("3 steps")).toBeVisible();
		await expect.element(screen.getByText("reading example.org/sky")).toBeVisible();
		// The one that is done is under Completed, closed at first, so its row is not there yet.
		await expect.element(screen.getByText("Old read")).not.toBeInTheDocument();
		await screen.getByRole("button", { name: "Completed (1)" }).click();
		await expect.element(screen.getByText("Done", { exact: true })).toBeVisible();
		await expect.element(screen.getByText("Run 2")).toBeVisible();
		// Only this chat's schedule.
		await expect.element(screen.getByText("Friday report")).toBeVisible();
		await expect.element(screen.getByText("Scheduled")).toBeVisible();
		await expect.element(screen.getByText("Another chat's")).not.toBeInTheDocument();
		await expect.element(screen.getByText("A coding one")).not.toBeInTheDocument();
		screen.unmount();
	});

	it("keeps failed, cancelled, interrupted and waiting tasks in view; a done one can be resumed", async () => {
		api.listChatTasks.mockResolvedValue([
			view({ id: "t1", title: "Done one", state: "done" }),
			view({ id: "t2", title: "Failed one", state: "failed" }),
			view({ id: "t3", title: "Cancelled one", state: "cancelled" }),
			view({ id: "t4", title: "Interrupted one", state: "interrupted" }),
			view({ id: "t5", title: "Waiting one", state: "needs_user" }),
		]);
		const onsend = vi.fn(() => true);
		const screen = await mount(onsend);
		await expect.element(screen.getByText("Waiting one")).toBeVisible();
		expect(screen.getByTestId("background-task-row").elements()).toHaveLength(4);
		await screen.getByRole("button", { name: "Completed (1)" }).click();
		await screen.getByRole("button", { name: "Resume Done one" }).click();
		expect(onsend).toHaveBeenCalledWith(expect.stringContaining("Done one"));
		screen.unmount();
	});

	it("shows no section for a chat with no background work", async () => {
		const screen = await mount();
		await expect.element(screen.getByText("No files yet")).toBeVisible();
		await expect.element(screen.getByTestId("background-work-heading")).not.toBeInTheDocument();
		screen.unmount();
	});

	it("cancels a working task, and the row follows the server's state", async () => {
		api.listChatTasks
			.mockResolvedValueOnce([view()])
			.mockResolvedValue([view({ state: "cancelled", progress: { steps: 3 } })]);
		const screen = await mount(() => true);
		await screen.getByRole("button", { name: "Cancel Sky colour" }).click();
		await vi.waitFor(() => expect(api.cancelChatTask).toHaveBeenCalledWith("conv123456", "t1"));
		await expect.element(screen.getByText("Cancelled")).toBeVisible();
		// Nothing left to cancel; it can be resumed.
		await expect
			.element(screen.getByRole("button", { name: "Cancel Sky colour" }))
			.not.toBeInTheDocument();
		await expect.element(screen.getByRole("button", { name: "Resume Sky colour" })).toBeVisible();
		screen.unmount();
	});

	it("says so when a task could not be cancelled", async () => {
		api.cancelChatTask.mockRejectedValue(new Error("status 500"));
		api.listChatTasks.mockResolvedValue([view()]);
		const screen = await mount();
		await screen.getByRole("button", { name: "Cancel Sky colour" }).click();
		await expect
			.element(screen.getByText("The task could not be cancelled. Try again."))
			.toBeVisible();
		screen.unmount();
	});

	it("resumes by asking the assistant in the chat, and closes the pane", async () => {
		api.listChatTasks.mockResolvedValue([view({ state: "interrupted" })]);
		const send = vi.fn(() => true);
		const screen = await mount(send);
		await expect.element(screen.getByText("Interrupted")).toBeVisible();
		await screen.getByRole("button", { name: "Resume Sky colour" }).click();
		expect(send).toHaveBeenCalledWith(
			"Continue the background task “Sky colour” from where it stopped."
		);
		expect(sidePane.open).toBe(false);
		screen.unmount();
	});

	it("keeps the pane open when the chat cannot take a message now", async () => {
		api.listChatTasks.mockResolvedValue([view({ state: "needs_user" })]);
		const screen = await mount(() => false);
		await expect.element(screen.getByText("Needs you")).toBeVisible();
		await screen.getByRole("button", { name: "Resume Sky colour" }).click();
		expect(sidePane.open).toBe(true);
		screen.unmount();
	});

	it("opens a task's side view from its row", async () => {
		api.listChatTasks.mockResolvedValue([view({ state: "done" })]);
		const screen = await mount();
		await screen.getByRole("button", { name: "Completed (1)" }).click();
		await screen.getByRole("button", { name: "Open Sky colour" }).click();
		expect(sidePane.view).toBe("backgroundTask");
		expect(sidePane.backgroundTaskId).toBe("t1");
		screen.unmount();
	});

	it("offers no Resume while it works, and no Cancel once it is over", async () => {
		const screen = await renderWithApp(BackgroundTaskRow, {
			task: view(),
			onopen: () => undefined,
			onresume: () => undefined,
			oncancel: () => undefined,
		});
		await expect
			.element(screen.getByRole("button", { name: "Resume Sky colour" }))
			.not.toBeInTheDocument();
		await expect.element(screen.getByRole("button", { name: "Cancel Sky colour" })).toBeVisible();
		screen.unmount();
		const done = await renderWithApp(BackgroundTaskRow, {
			task: view({ state: "done" }),
			onopen: () => undefined,
			onresume: () => undefined,
			oncancel: () => undefined,
		});
		await expect
			.element(done.getByRole("button", { name: "Cancel Sky colour" }))
			.not.toBeInTheDocument();
		await expect.element(done.getByRole("button", { name: "Resume Sky colour" })).toBeVisible();
		done.unmount();
	});
});

describe("A background task's side view", () => {
	const detail = (over: Partial<BackgroundTaskDetail> = {}): BackgroundTaskDetail => ({
		...view({ state: "done", progress: { steps: 2 } }),
		thread: [
			{ kind: "asked", text: "Find the colour of the sky." },
			{
				kind: "call",
				id: "c1",
				tool: "web_search",
				label: "search “sky colour”",
				args: "{}",
				outcome: "ok",
				result: "Blue.",
			},
			{ kind: "wrote", text: "The sky is blue." },
		],
		result: "The sky is blue.",
		...over,
	});

	const mountPane = () => {
		sidePane.openBackgroundTask("t1");
		return renderWithApp(
			BackgroundTaskPane,
			{},
			{ page: { route: { id: "/conversation/[id]" }, params: { id: "conv123456" }, data: {} } }
		);
	};

	it("shows what it was asked, its steps, the result and its state", async () => {
		api.getChatTask.mockResolvedValue(detail());
		const screen = await mountPane();
		await expect
			.element(screen.getByTestId("background-task-pane-state"))
			.toMatchTextContent("Done");
		await expect.element(screen.getByText("Find the colour of the sky.")).toBeVisible();
		await expect.element(screen.getByText("search “sky colour”")).toBeVisible();
		await expect
			.element(screen.getByTestId("background-task-result"))
			.toMatchTextContent("The sky is blue.");
		expect(api.getChatTask).toHaveBeenCalledWith("conv123456", "t1");
		screen.unmount();
	});

	it("names the tools a task needs approved, and why one failed", async () => {
		api.getChatTask.mockResolvedValue(
			detail({
				state: "needs_user",
				blocked: ["crm:lookup"],
				result: undefined,
				error: "It ran out of steps.",
			})
		);
		const screen = await mountPane();
		await expect.element(screen.getByText(/needs your approval to use crm:lookup/)).toBeVisible();
		await expect.element(screen.getByText("It ran out of steps.")).toBeVisible();
		screen.unmount();
	});

	it("goes back to the list", async () => {
		api.getChatTask.mockResolvedValue(detail());
		const screen = await mountPane();
		await screen.getByRole("button", { name: "Back to the list" }).click();
		expect(sidePane.view).toBe("library");
		screen.unmount();
	});

	it("says so when the task cannot be loaded", async () => {
		api.getChatTask.mockRejectedValue(new Error("status 404"));
		const screen = await mountPane();
		await expect.element(screen.getByText("Background work could not be loaded.")).toBeVisible();
		screen.unmount();
	});
});

describe("archiving and deleting a background task", () => {
	const done = (over: Partial<BackgroundTaskView> = {}) => view({ state: "done", ...over });

	it("reads the tasks again when a turn ends, as the assistant may have changed them", async () => {
		loading.set(true);
		api.listChatTasks.mockReset().mockResolvedValue([done()]);
		const screen = await mount();
		await expect.element(screen.getByRole("button", { name: "Completed (1)" })).toBeInTheDocument();
		// The assistant archived it during the turn; nothing is working, so nothing polls.
		api.listChatTasks.mockResolvedValue([done({ archived: true })]);
		loading.set(false);
		await expect.element(screen.getByRole("button", { name: "Archived (1)" })).toBeInTheDocument();
		// Once on opening, once when the turn ended.
		expect(api.listChatTasks).toHaveBeenCalledTimes(2);
		screen.unmount();
	});

	it("keeps an archive error, and leaves the schedules, when a turn ends", async () => {
		loading.set(true);
		api.listChatTasks.mockReset().mockResolvedValue([done()]);
		api.archiveChatTask.mockReset().mockResolvedValue("busy");
		const screen = await mount();
		await screen.getByRole("button", { name: "Completed (1)" }).click();
		await screen.getByRole("button", { name: "Manage Sky colour" }).click();
		await screen.getByTestId("entry-archive").click();
		await expect.element(screen.getByRole("alert")).toBeVisible();
		const [tasksRead, schedulesRead] = [api.listChatTasks, api.listSchedules].map(
			(read) => read.mock.calls.length
		);
		loading.set(false);
		await vi.waitFor(() => expect(api.listChatTasks).toHaveBeenCalledTimes(tasksRead + 1));
		await settled();
		await expect.element(screen.getByRole("alert")).toBeVisible();
		expect(api.listSchedules).toHaveBeenCalledTimes(schedulesRead);
		screen.unmount();
	});

	it("offers the menu once the task is not working", async () => {
		api.listChatTasks.mockResolvedValue([view(), done({ id: "t2", title: "Old read" })]);
		const screen = await mount();
		await screen.getByRole("button", { name: "Completed (1)" }).click();
		await expect
			.element(screen.getByRole("button", { name: "Manage Old read" }))
			.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^Manage/ }).elements()).toHaveLength(1);
		screen.unmount();
	});

	it("archives a task, and lists it under Archived without Resume", async () => {
		api.listChatTasks
			.mockResolvedValueOnce([done({ state: "failed" })])
			.mockResolvedValue([done({ state: "failed", archived: true })]);
		api.archiveChatTask.mockReset().mockResolvedValue("ok");
		const screen = await mount(() => true);
		await screen.getByRole("button", { name: "Manage Sky colour" }).click();
		await screen.getByTestId("entry-archive").click();
		expect(api.archiveChatTask).toHaveBeenCalledWith("conv123456", "t1", true);
		await expect.element(screen.getByTestId("background-work-heading")).not.toBeInTheDocument();
		await screen.getByRole("button", { name: "Archived (1)" }).click();
		await expect.element(screen.getByTestId("background-task-row")).toBeInTheDocument();
		await expect.element(screen.getByTestId("background-task-resume")).not.toBeInTheDocument();
		screen.unmount();
	});

	it("deletes a task after the question", async () => {
		api.listChatTasks.mockResolvedValue([done({ movedFrom: "card-1" })]);
		api.deleteChatTask.mockReset().mockResolvedValue("ok");
		const screen = await mount();
		await screen.getByRole("button", { name: "Completed (1)" }).click();
		await screen.getByRole("button", { name: "Manage Sky colour" }).click();
		await screen.getByTestId("entry-delete").click();
		await screen.getByRole("button", { name: "Delete task" }).click();
		expect(api.deleteChatTask).toHaveBeenCalledWith("conv123456", "t1");
		await expect.element(screen.getByTestId("background-task-row")).not.toBeInTheDocument();
		// The card it was moved from says that its transcript is gone.
		expect(subAgentMarks.isDeleted("card-1")).toBe(true);
		subAgentMarks.set();
		screen.unmount();
	});
});
