import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import NavConversationItem from "./NavConversationItem.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { ACTIVE_GENERATIONS_CONTEXT_KEY } from "#lib/stores/activeGenerations.svelte.ts";
import { codeDeviceList, clearCodeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { codeTreeCache } from "#lib/stores/codeTreeCache.svelte.ts";
import { clearSessionChats, sessionChats } from "#lib/stores/codeSessionChats.svelte.ts";
import { clearPending, publishPending } from "#lib/stores/codeNeedsYou.svelte.ts";
import { cancelReveal, revealAsk } from "#lib/stores/revealAsk.svelte.ts";
import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";

const conv = {
	id: "c1",
	title: "A rather long chat title that has to give way to the mark beside it",
	updatedAt: new Date(),
};

function seed(states: Record<string, CodeAgentSession["state"]>, online = true) {
	codeDeviceList.devices = [
		{ id: "d", name: "box", status: "paired", online } as (typeof codeDeviceList.devices)[number],
	];
	codeTreeCache.trees.d = {
		off: false,
		workspaces: [],
		agents: Object.entries(states).map(([id, state]) => ({ id, state }) as CodeAgentSession),
	};
	sessionChats.links = Object.fromEntries(Object.keys(states).map((id) => [`d:${id}`, "c1"]));
}

describe("NavConversationItem's mark", () => {
	let host: HTMLElement;

	beforeEach(() => {
		host = document.createElement("div");
		host.id = "app";
		host.style.width = "300px";
		document.body.appendChild(host);
	});

	afterEach(() => {
		cancelReveal();
		clearSessionChats();
		clearCodeDeviceList();
		clearPending();
		delete codeTreeCache.trees.d;
		host.remove();
	});

	const mount = () =>
		renderWithApp(
			NavConversationItem,
			{ conv, projectName: "Budget" },
			{
				baseElement: host,
				context: new Map<unknown, unknown>([
					[ACTIVE_GENERATIONS_CONTEXT_KEY, { has: () => false }],
				]),
			}
		);
	const mark = () => host.querySelector('[data-testid="session-mark"]');

	it("says Needs you over Working, follows the pending asks, and clears", async () => {
		seed({ a: "running", b: "waiting-permission" });
		const screen = await mount();
		await vi.waitFor(() => expect(mark()?.textContent?.trim()).toBe("Needs you"));
		codeTreeCache.trees.d.agents[1].state = "idle";
		await vi.waitFor(() => expect(mark()?.textContent?.trim()).toBe("Working"));
		publishPending([{ deviceId: "d", sessionId: "b" }]);
		await vi.waitFor(() => expect(mark()?.textContent?.trim()).toBe("Needs you"));
		clearPending();
		codeTreeCache.trees.d.agents[0].state = "idle";
		await vi.waitFor(() => expect(mark()).toBeNull());
		screen.unmount();
	});

	it("has no mark for an offline computer, or a chat with no sessions", async () => {
		seed({ a: "waiting-permission" }, false);
		const screen = await mount();
		expect(mark()).toBeNull();
		sessionChats.links = {};
		codeDeviceList.devices[0].online = true;
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(mark()).toBeNull();
		screen.unmount();
	});

	it("keeps the mark whole beside a long title, and asks to show the session on a click", async () => {
		seed({ a: "waiting-permission" });
		const screen = await mount();
		await vi.waitFor(() => expect(mark()).not.toBeNull());
		const element = mark() as HTMLElement;
		expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
		const link = host.querySelector("a") as HTMLAnchorElement;
		expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(
			host.getBoundingClientRect().right
		);
		link.addEventListener("click", (event) => event.preventDefault());
		link.click();
		expect(revealAsk.conversationId).toBe("c1");
		// A user who scrolls first is left alone.
		window.dispatchEvent(new WheelEvent("wheel"));
		expect(revealAsk.conversationId).toBeNull();
		// So is one who presses anything else: a button, a scrollbar. The press of the click
		// that asked does not count.
		await userEvent.click(link);
		expect(revealAsk.conversationId).toBe("c1");
		window.dispatchEvent(new PointerEvent("pointerdown"));
		expect(revealAsk.conversationId).toBeNull();
		screen.unmount();
	});
});
