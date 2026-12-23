/** "Continue in background" on a working sub-agent card (ADR 0143). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import SubAgentCard from "./SubAgentCard.svelte";
import {
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageSubAgentUpdate,
	type MessageToolUpdate,
} from "#lib/types/MessageUpdate.ts";

const state = (over: Partial<MessageSubAgentUpdate> = {}): MessageSubAgentUpdate => ({
	type: MessageUpdateType.SubAgent,
	uuid: "card 1",
	title: "Compare the licences",
	model: "Big One",
	status: "running",
	activity: "reading a.test/license",
	steps: [],
	...over,
});

const note = (text: string): MessageToolUpdate =>
	({
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Result,
		uuid: "card 1",
		result: {
			status: "success",
			call: { name: "delegate", parameters: {} },
			outputs: [{ text }],
			display: true,
		},
	}) as unknown as MessageToolUpdate;

const mount = (props: Parameters<typeof renderWithApp<typeof SubAgentCard>>[1], chat = true) =>
	renderWithApp(SubAgentCard, props, {
		page: { route: { id: "/conversation/[id]" }, params: chat ? { id: "conv1" } : {}, data: {} },
	});

afterEach(() => vi.unstubAllGlobals());

describe("Continue in background", () => {
	it("is offered while it works, and asks the server to move it", async () => {
		const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const screen = await mount({ update: state(), loading: true });
		await screen
			.getByRole("button", { name: "Continue Compare the licences in the background" })
			.click();
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
		expect(fetchMock.mock.calls[0]).toEqual([
			"/api/v3/conversations/conv1/subagents/card%201/background",
			{ method: "POST" },
		]);
		screen.unmount();
	});

	it("is not offered once it is over, in a message nobody streams, or outside a chat", async () => {
		for (const props of [
			{ update: state({ status: "done", activity: undefined }), loading: true },
			{ update: state(), loading: false },
		]) {
			const screen = await mount(props);
			await expect.element(screen.getByTestId("subagent-to-background")).not.toBeInTheDocument();
			screen.unmount();
		}
		const outside = await mount({ update: state(), loading: true }, false);
		await expect.element(outside.getByTestId("subagent-to-background")).not.toBeInTheDocument();
		outside.unmount();
	});

	it("says so when it has already finished, or the most tasks are running", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("{}", { status: 404 }))
		);
		let screen = await mount({ update: state(), loading: true });
		await screen.getByTestId("subagent-to-background").click();
		await expect.element(screen.getByText("It has already finished.")).toBeVisible();
		screen.unmount();

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("{}", { status: 409 }))
		);
		screen = await mount({ update: state(), loading: true });
		await screen.getByTestId("subagent-to-background").click();
		await expect.element(screen.getByText(/most background tasks running/)).toBeVisible();
		screen.unmount();
	});

	it("reads Continues in background once it was moved, and the note is not shown as an answer", async () => {
		const screen = await mount({
			update: state({ status: "background", activity: undefined }),
			tool: [note("The sub-agent was moved to the background as task 123.")],
			loading: false,
		});
		await expect
			.element(screen.getByTestId("subagent-status"))
			.toMatchTextContent("Continues in background");
		await expect
			.element(screen.getByTestId("subagent-card"))
			.toHaveAttribute("data-status", "background");
		await expect.element(screen.getByTestId("subagent-preview")).not.toBeInTheDocument();
		screen.unmount();
	});
});
