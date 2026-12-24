import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { get } from "svelte/store";

const listSessionChats = vi.hoisted(() => vi.fn(async () => ({ links: [] })));
vi.mock("#lib/codeApi.ts", () => ({ listSessionChats }));
vi.mock("#lib/stores/codeReauth.svelte.ts", () => ({ onCodeReauth: () => () => undefined }));

import {
	chatDeleted,
	chatRenamed,
	chatsDeleted,
	projectDeleted,
	projectsDeleted,
} from "./chatSync";
import { newConversationsStore } from "./conversations.svelte";
import { clearProjectsCache, projectsTreeCache } from "./projectsTreeCache.svelte";
import { projectsRevision } from "./projectsRevision";
import { clearSessionChats, noteSessions } from "./codeSessionChats.svelte";

const row = (id: string) => ({ id, title: id, model: "m", updatedAt: new Date().toISOString() });
const listed = (id: string, projectId?: string) => ({
	id,
	title: id,
	updatedAt: new Date(),
	...(projectId ? { projectId } : {}),
});

describe("a chat listed twice", () => {
	const store = newConversationsStore();

	beforeEach(async () => {
		clearSessionChats();
		clearProjectsCache();
		listSessionChats.mockClear();
		store.init([listed("a", "p"), listed("b", "p"), listed("c")]);
		projectsTreeCache.projects = [{ id: "p", name: "P", conversationCount: 2 } as never];
		projectsTreeCache.chats = { p: [row("a"), row("b")] };
		noteSessions(["d:s"]);
		await vi.waitFor(() => expect(listSessionChats).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 0));
		listSessionChats.mockClear();
	});
	afterEach(() => {
		clearProjectsCache();
		clearSessionChats();
	});

	it("takes a new title in both lists", () => {
		chatRenamed(store, "a", "Budget");
		expect(store.titles.a).toBe("Budget");
		expect(store.list[0]).toMatchObject({ title: "Budget", titleByUser: true });
		expect(projectsTreeCache.chats.p[0]).toMatchObject({ title: "Budget", titleByUser: true });
	});

	it("leaves both lists when deleted, and the count and links are read again", () => {
		const before = get(projectsRevision);
		chatDeleted(store, "a");
		expect(store.list.map((c) => c.id)).toEqual(["b", "c"]);
		expect(projectsTreeCache.chats.p.map((c) => c.id)).toEqual(["b"]);
		expect(get(projectsRevision)).toBeGreaterThan(before);
		expect(listSessionChats).toHaveBeenCalledTimes(1);
	});

	it("goes with its deleted project", () => {
		projectDeleted(store, "p", false);
		expect(store.list.map((c) => c.id)).toEqual(["c"]);
		expect(projectsTreeCache.chats.p).toBeUndefined();
		expect(projectsTreeCache.projects).toEqual([]);
		expect(listSessionChats).toHaveBeenCalledTimes(1);
	});

	it("reads projects and links once for a bulk delete", () => {
		const before = get(projectsRevision);
		chatsDeleted(store, ["a", "b", "c"]);
		expect(store.list).toEqual([]);
		expect(get(projectsRevision)).toBe(before + 1);
		expect(listSessionChats).toHaveBeenCalledTimes(1);
		projectsDeleted(store, ["p", "q"], false);
		expect(get(projectsRevision)).toBe(before + 2);
		chatsDeleted(store, []);
		projectsDeleted(store, [], false);
		expect(get(projectsRevision)).toBe(before + 2);
	});

	it("stays, in no project, when its project's chats are kept", () => {
		projectDeleted(store, "p", true);
		expect(store.list.map((c) => [c.id, c.projectId])).toEqual([
			["a", undefined],
			["b", undefined],
			["c", undefined],
		]);
	});
});
