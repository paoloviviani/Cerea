import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import ChatMessage from "./ChatMessage.svelte";

beforeEach(() => vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 })));
afterEach(async () => {
	await unmountRendered();
	vi.unstubAllGlobals();
});

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const call = (uuid: string, name: string) => ({
	type: "tool",
	subtype: "call",
	uuid,
	call: { name, parameters: {} },
});
const result = (uuid: string, name: string, extra: Record<string, unknown> = {}) => ({
	type: "tool",
	subtype: "result",
	uuid,
	result: {
		status: "success",
		call: { name, parameters: {} },
		outputs: [{ text: "ok" }],
		display: true,
		...extra,
	},
});
const image = {
	outputs: [{ text: "", content: [{ type: "image", mimeType: "image/png", data: PNG }] }],
};
const app = {
	app: { sha256: "a".repeat(64), uri: "ui://probe/page", server: "Probe", connectorId: "c1" },
};
const approval = {
	type: "elicitation",
	subtype: "request",
	request: {
		elicitationId: "ap1",
		serverName: "Probe",
		message: "Run it?",
		mode: "form",
		toolApproval: { tool: "show_time", args: {} },
	},
};

const props = (updates: unknown[], loading: boolean, content = "") =>
	({
		message: { id: "m1", from: "assistant", content, children: [], updates },
		loading,
		isLast: true,
		readOnly: false,
	}) as never;
const mount = (updates: unknown[]) =>
	renderWithApp(ChatMessage, props(updates, true), {
		page: { params: { id: "0123456789abcdef01234567" } },
	});

describe("a card in a message is mounted once", () => {
	it("an app view stays the same element when an earlier call returns an image, and when the turn ends", async () => {
		const calls = [call("a", "plain"), call("shot", "shot"), call("p", "probe"), call("z", "z")];
		const before = [...calls, result("a", "plain"), result("p", "probe", app)];
		const view = await mount(before);
		const frame = () => view.baseElement.querySelector('[data-testid="mcp-app"]');
		await vi.waitFor(() => expect(frame()).not.toBeNull());
		const first = frame();

		const all = [...before, result("shot", "shot", image), result("z", "z")];
		await view.rerender(props(all, true));
		expect(frame()).toBe(first);

		await view.rerender(props(all, false, "Done."));
		await expect.element(view.getByText("Used 2 tools")).toBeVisible();
		expect(frame()).toBe(first);

		// Unfolding and folding the run the app belongs to only adds and removes its rows.
		const toggle = view.getByText("Used 2 tools");
		await toggle.click();
		await expect.element(view.getByText("Used tool probe")).toBeVisible();
		await toggle.click();
		await expect.element(view.getByText("Used tool probe")).not.toBeInTheDocument();
		expect(frame()).toBe(first);
	});

	it("opening a tool's details puts them below its app, which does not move", async () => {
		const updates = [call("p", "probe"), result("p", "probe", app)];
		const view = await mount(updates);
		await view.rerender(props(updates, false, "Done."));
		const frame = () => view.baseElement.querySelector('[data-testid="mcp-app"]') as HTMLElement;
		await vi.waitFor(() => expect(frame()).not.toBeNull());
		const first = frame();
		const top = first.getBoundingClientRect().top;
		await view.getByText("Used tool probe").click();
		const input = view.getByText("Input", { exact: true });
		await expect.element(input).toBeVisible();
		expect(frame()).toBe(first);
		expect(first.getBoundingClientRect().top).toBe(top);
		expect(
			first.compareDocumentPosition(input.element()) & Node.DOCUMENT_POSITION_FOLLOWING
		).toBeTruthy();
	});

	it("an app view and an open approval stay when an earlier call becomes a card of its own", async () => {
		const before = [
			call("m", "remember"),
			call("shot", "shot"),
			call("p", "probe"),
			call("b", "show_time"),
			result("p", "probe", app),
			approval,
		];
		const view = await mount(before);
		const allow = view.getByRole("button", { name: "Allow once" });
		await expect.element(allow).toBeVisible();
		const button = allow.element();
		const frame = () => view.baseElement.querySelector('[data-testid="mcp-app"]');
		const first = frame();
		expect(first).not.toBeNull();

		// The memory card replaces its call's row, which was above both.
		const memory = { type: "memory", uuid: "m", action: "remembered", text: "Likes tea" };
		await view.rerender(props([...before, memory, result("shot", "shot", image)], true));
		await expect.element(view.getByText("Likes tea")).toBeVisible();
		expect(allow.element()).toBe(button);
		expect(frame()).toBe(first);
	});
});

describe("a finished run of thinking and tools", () => {
	it("hides its rows until opened, and keeps open the thinking the reader had opened", async () => {
		const updates = [call("a", "plain"), result("a", "plain")];
		const view = await mount(updates);
		await view.rerender(props(updates, true, "<think>Reasoning A</think>"));
		await view.getByText("Thinking", { exact: true }).click();
		await expect.element(view.getByText("Reasoning A")).toBeVisible();

		await view.rerender(props(updates, false, "<think>Reasoning A</think>"));
		await expect.element(view.getByText("Used 1 tool")).toBeVisible();
		await expect.element(view.getByText("Reasoning A")).not.toBeInTheDocument();
		await view.getByText("Used 1 tool").click();
		await expect.element(view.getByText("Reasoning A")).toBeVisible();
		await expect.element(view.getByText("Used tool plain")).toBeVisible();
	});
});
