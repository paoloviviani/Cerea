import { afterEach, describe, expect, it, vi } from "vitest";
import { chatListBody } from "#lib/components/__tests__/chatList.ts";
import { newConversationsStore } from "./conversations.svelte";

describe("conversationsStore.refresh", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("keeps each chat's project, so the Chats branch can leave project chats out", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json(
					chatListBody(
						[
							{ id: "a", title: "loose chat", updatedAt: "2026-10-07T10:00:00Z" },
							{
								id: "b",
								title: "project chat",
								updatedAt: "2026-10-07T09:00:00Z",
								projectId: "p1",
							},
						],
						"next"
					)
				)
			)
		);
		const store = newConversationsStore();
		await store.refresh();

		expect(store.list.map((c) => [c.id, c.projectId])).toEqual([
			["a", undefined],
			["b", "p1"],
		]);
		expect(store.nextCursor).toBe("next");
	});

	it("is empty for a visitor who is refused, and keeps the list when the read fails", async () => {
		const store = newConversationsStore();
		store.init([{ id: "a", title: "A", updatedAt: new Date() }]);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("down", { status: 502 }))
		);
		vi.spyOn(console, "error").mockImplementation(() => {});
		await store.refresh();
		expect(store.list).toHaveLength(1);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ code: "unauthenticated" }, { status: 401 }))
		);
		await store.refresh();
		expect(store.list).toEqual([]);
		vi.restoreAllMocks();
	});
});

describe("conversationsStore.setProject", () => {
	it("moves a chat in and out of a project by replacing the list", () => {
		const store = newConversationsStore();
		store.init([
			{ id: "a", title: "A", updatedAt: new Date() },
			{ id: "b", title: "B", updatedAt: new Date() },
		]);
		const before = store.list;
		store.setProject("a", "p1");
		expect(store.list).not.toBe(before);
		expect(store.list.map((c) => [c.id, c.projectId])).toEqual([
			["a", "p1"],
			["b", undefined],
		]);
		store.setProject("a", undefined);
		expect(store.list[0].projectId).toBeUndefined();
	});
});
