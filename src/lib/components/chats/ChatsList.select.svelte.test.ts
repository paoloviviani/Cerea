/**
 * Selecting several chats on the `/chats` list: "Select" turns the rows into
 * checkboxes, Archive and Delete act on the ticked ones, and the rows leave.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { chatListBody } from "../__tests__/chatList.ts";

import { get } from "svelte/store";
import { projectsRevision } from "#lib/stores/projectsRevision.ts";
import ChatsList from "./ChatsList.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

const ROWS = ["a1", "a2", "a3"].map((id, i) => ({
	id,
	title: `Chat ${i + 1}`,
	model: "m",
	updatedAt: new Date().toISOString(),
}));

const text = () => document.body.textContent ?? "";
const byTestId = (id: string) =>
	document.body.querySelector(`[data-testid="${id}"]`) as HTMLElement;
const button = (label: string) =>
	[...document.body.querySelectorAll("button")].find(
		(b) => b.textContent?.trim() === label
	) as HTMLButtonElement;

describe("ChatsList selection", () => {
	let seen: { method: string; url: string; body?: string }[];

	beforeEach(() => {
		seen = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				if (url.includes("/api/v3/projects")) return Response.json({ items: [], nextCursor: null });
				if (/\/api\/v3\/conversations\/[^/]+$/.test(url)) {
					seen.push({ method, url, body: init?.body as string | undefined });
					return method === "DELETE"
						? new Response(null, { status: 204 })
						: Response.json({ leftProject: false });
				}
				return Response.json(chatListBody(ROWS));
			})
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
	});

	async function selectFirstTwo() {
		await renderWithApp(ChatsList, {} as never);
		await vi.waitFor(() => expect(text()).toContain("Chat 1"));
		byTestId("chats-select").click();
		await vi.waitFor(() => expect(byTestId("selection-bar")).not.toBeNull());
		const checks = document.body.querySelectorAll<HTMLInputElement>(
			'[data-testid="chats-row-check"]'
		);
		expect(checks).toHaveLength(3);
		checks[0].click();
		checks[1].click();
		await vi.waitFor(() => expect(text()).toContain("2 selected"));
	}

	it("archives the ticked chats and takes them off the list", async () => {
		await selectFirstTwo();
		byTestId("chats-bulk-archive").click();
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		expect(seen.map((call) => call.method)).toEqual(["PATCH", "PATCH"]);
		expect(seen[0].body).toContain('"archived":true');
		await vi.waitFor(() => expect(text()).not.toContain("Chat 1"));
		expect(text()).not.toContain("Chat 2");
		expect(text()).toContain("Chat 3");
		// Done: selection mode ends.
		expect(byTestId("selection-bar")).toBeNull();
	});

	it("asks before deleting, then deletes only the ticked chats", async () => {
		await selectFirstTwo();
		byTestId("chats-bulk-delete").click();
		await vi.waitFor(() => expect(text()).toContain("Delete 2 chats"));
		expect(seen).toHaveLength(0);
		const confirm = [...document.body.querySelectorAll("button")]
			.filter((b) => b.textContent?.trim() === "Delete")
			.at(-1) as HTMLButtonElement;
		const revision = get(projectsRevision);
		confirm.click();
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		expect(seen.every((call) => call.method === "DELETE")).toBe(true);
		await vi.waitFor(() => expect(text()).not.toContain("Chat 1"));
		expect(text()).toContain("Chat 3");
		// Projects are read again once, not once per chat.
		expect(get(projectsRevision)).toBe(revision + 1);
	});

	it("does nothing when selection is cancelled", async () => {
		await selectFirstTwo();
		button("Cancel").click();
		await vi.waitFor(() => expect(byTestId("selection-bar")).toBeNull());
		expect(seen).toHaveLength(0);
		expect(text()).toContain("Chat 1");
	});
});
