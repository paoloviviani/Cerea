import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import SubagentCard from "./SubagentCard.svelte";
import type { AgentStreamUpdate, SubagentPages } from "#lib/types/CodeAgent.ts";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

const read: AgentStreamUpdate[] = [
	{
		type: "transcript",
		messages: [{ message: { id: "u", from: "user", content: "Look around", children: [] } }],
	},
];

describe("SubagentCard", () => {
	it("keeps what it read when a refresh fails, and hands each read the same pages", async () => {
		const held: SubagentPages[] = [];
		const load = vi.fn(async (pages: SubagentPages) => {
			held.push(pages);
			if (held.length > 1) throw new Error("The computer did not answer");
			return read;
		});
		const anchor = {
			subagent: { id: "s1", title: "Scout", status: "running" as const, updatedAt: "1" },
			fallbackTitle: "Scout",
			load,
		};
		const screen = await render(SubagentCard, { props: { anchor: anchor as never } });
		await screen.getByRole("button", { name: /Scout/ }).click();
		await expect.element(screen.getByText("Look around")).toBeVisible();
		await vi.waitFor(() => expect(load.mock.calls.length).toBeGreaterThan(1), { timeout: 8000 });
		await new Promise((resolve) => setTimeout(resolve, 100));
		await expect.element(screen.getByText("Look around")).toBeVisible();
		expect(held[1]).toBe(held[0]);
	});
});
