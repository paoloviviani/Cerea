import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listSessionChats = vi.hoisted(() => vi.fn());
vi.mock("#lib/codeApi.ts", () => ({ listSessionChats }));
vi.mock("#lib/stores/codeReauth.svelte.ts", () => ({
	onCodeReauth: (fn: () => void) => {
		reauth.push(fn);
		return () => undefined;
	},
}));
const reauth = vi.hoisted(() => [] as (() => void)[]);

import {
	SESSION_CHATS_RETRY_MS,
	SESSION_HOLD_MS,
	SESSION_HOLD_RETRY_MS,
	SESSION_NEW_MS,
	chatsChanged,
	clearSessionChats,
	isStandalone,
	noteComputers,
	noteSessions,
	refreshSessionChats,
	sessionChats,
	sessionsOfChat,
} from "./codeSessionChats.svelte";

const link = (sessionId: string, conversationId = "c1") => ({
	deviceId: "d",
	sessionId,
	conversationId,
});

describe("the session-to-chat links", () => {
	beforeEach(() => {
		clearSessionChats();
		listSessionChats.mockReset();
	});
	afterEach(() => vi.useRealTimers());

	it("holds a session back until a read has covered it", async () => {
		let answer: (value: unknown) => void = () => {};
		listSessionChats.mockReturnValue(new Promise((resolve) => (answer = resolve)));
		noteSessions(["d:mine", "d:linked"]);
		expect(isStandalone("d:mine")).toBe(false);
		answer({ links: [link("linked")] });
		await vi.waitFor(() => expect(isStandalone("d:mine")).toBe(true));
		expect(isStandalone("d:linked")).toBe(false);
		expect(sessionsOfChat("c1")).toEqual(["d:linked"]);
	});

	it("reads again only for a session it has not asked about", async () => {
		listSessionChats.mockResolvedValue({ links: [] });
		noteSessions(["d:a"]);
		await vi.waitFor(() => expect(isStandalone("d:a")).toBe(true));
		noteSessions(["d:a"]);
		expect(listSessionChats).toHaveBeenCalledTimes(1);
		noteSessions(["d:a", "d:b"]);
		await vi.waitFor(() => expect(isStandalone("d:b")).toBe(true));
		expect(listSessionChats).toHaveBeenCalledTimes(2);
	});

	it("reads once more for a session that appeared during a read", async () => {
		const answers: ((value: unknown) => void)[] = [];
		listSessionChats.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
		noteSessions(["d:a"]);
		noteSessions(["d:a", "d:b"]);
		answers[0]({ links: [] });
		await vi.waitFor(() => expect(answers).toHaveLength(2));
		expect(isStandalone("d:b")).toBe(false);
		answers[1]({ links: [link("b")] });
		await vi.waitFor(() => expect(sessionsOfChat("c1")).toEqual(["d:b"]));
	});

	it("shows sessions when the read fails, and retries later, never in a loop", async () => {
		vi.useFakeTimers();
		listSessionChats.mockRejectedValueOnce(new Error("down")).mockResolvedValue({ links: [] });
		noteSessions(["d:a"]);
		await vi.advanceTimersByTimeAsync(10);
		expect(isStandalone("d:a")).toBe(true);
		noteSessions(["d:a", "d:b"]);
		await vi.advanceTimersByTimeAsync(10);
		expect(listSessionChats).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(SESSION_CHATS_RETRY_MS);
		expect(listSessionChats).toHaveBeenCalledTimes(2);
		expect(sessionChats.failed).toBe(false);
		expect(sessionChats.asked).toHaveProperty(["d:b"]);
	});

	it("drops an answer from before a clear (sign-out, another account, stale sign-in)", async () => {
		let answer: (value: unknown) => void = () => {};
		listSessionChats.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
		const read = refreshSessionChats();
		reauth[0]();
		answer({ links: [link("a")] });
		await read;
		expect(sessionChats.links).toEqual({});
	});

	it("asks again for a session first seen while a chat was generating, until its link is there", async () => {
		vi.useFakeTimers();
		listSessionChats.mockResolvedValue({ links: [] });
		noteSessions(["d:new"], true);
		await vi.advanceTimersByTimeAsync(10);
		expect(isStandalone("d:new")).toBe(false);
		listSessionChats.mockResolvedValue({ links: [link("new")] });
		await vi.advanceTimersByTimeAsync(SESSION_HOLD_RETRY_MS);
		expect(listSessionChats).toHaveBeenCalledTimes(2);
		expect(sessionsOfChat("c1")).toEqual(["d:new"]);
		// Linked: nothing is left to ask for.
		await vi.advanceTimersByTimeAsync(SESSION_HOLD_MS);
		expect(listSessionChats).toHaveBeenCalledTimes(2);
	});

	it("counts a held session standalone after 30 seconds, and asks no more", async () => {
		vi.useFakeTimers();
		listSessionChats.mockResolvedValue({ links: [] });
		noteSessions(["d:new"], true);
		await vi.advanceTimersByTimeAsync(SESSION_HOLD_MS - 1000);
		expect(isStandalone("d:new")).toBe(false);
		// A session spawned by a held one waits with it.
		noteSessions(["d:new", "d:child"]);
		await vi.advanceTimersByTimeAsync(10);
		expect(isStandalone("d:child", ["d:child", "d:new"])).toBe(false);
		await vi.advanceTimersByTimeAsync(SESSION_HOLD_RETRY_MS);
		expect(isStandalone("d:new")).toBe(true);
		const calls = listSessionChats.mock.calls.length;
		expect(calls).toBeLessThan(10);
		await vi.advanceTimersByTimeAsync(SESSION_HOLD_MS);
		expect(listSessionChats).toHaveBeenCalledTimes(calls);
	});

	it("holds no session that was seen before a chat began generating", async () => {
		listSessionChats.mockResolvedValue({ links: [] });
		noteSessions(["d:old"]);
		await vi.waitFor(() => expect(isStandalone("d:old")).toBe(true));
		noteSessions(["d:old"], true);
		expect(isStandalone("d:old")).toBe(true);
	});

	const session = (id: string, ageMs = SESSION_NEW_MS * 10) => ({
		id,
		updatedAt: new Date(Date.now() - ageMs).toISOString(),
	});
	const computer = (
		sessions: ReturnType<typeof session>[],
		readAt: number | undefined,
		online = true
	) => [{ deviceId: "d", online, readAt, sessions }];

	it("holds nothing a computer already had when the page was reloaded during an answer", async () => {
		listSessionChats.mockResolvedValue({ links: [] });
		noteComputers(computer([session("old"), session("fresh", 1000)], 1), true);
		await vi.waitFor(() => expect(isStandalone("d:old")).toBe(true));
		// One that changed just now may be the chat's: it waits for its link.
		expect(isStandalone("d:fresh")).toBe(false);
		// What appears in a later read is new, whatever its time says.
		noteComputers(computer([session("old"), session("later")], 2), true);
		await vi.waitFor(() => expect(sessionChats.asked).toHaveProperty(["d:later"]));
		expect(isStandalone("d:later")).toBe(false);
	});

	it("holds nothing a computer had when it came back online", async () => {
		listSessionChats.mockResolvedValue({ links: [] });
		noteComputers(computer([session("a")], 1), true);
		noteComputers(computer([session("a")], 1, false), true);
		// Back, with the list from before it left still on screen: then the fresh one.
		noteComputers(computer([session("a")], 1), true);
		noteComputers(computer([session("a"), session("meanwhile")], 2), true);
		await vi.waitFor(() => expect(isStandalone("d:meanwhile")).toBe(true));
		noteComputers(computer([session("a"), session("meanwhile"), session("next")], 3), true);
		await vi.waitFor(() => expect(sessionChats.asked).toHaveProperty(["d:next"]));
		expect(isStandalone("d:next")).toBe(false);
	});

	it("reads again when a chat changes, once something has been asked", async () => {
		listSessionChats.mockResolvedValue({ links: [] });
		chatsChanged();
		expect(listSessionChats).not.toHaveBeenCalled();
		noteSessions(["d:a"]);
		await vi.waitFor(() => expect(isStandalone("d:a")).toBe(true));
		chatsChanged();
		expect(listSessionChats).toHaveBeenCalledTimes(2);
	});

	it("files a session spawned by a chat's session under that chat", async () => {
		listSessionChats.mockResolvedValue({ links: [link("root")] });
		noteSessions(["d:root", "d:child"]);
		await vi.waitFor(() => expect(sessionsOfChat("c1")).toEqual(["d:root"]));
		expect(isStandalone("d:child", ["d:child", "d:root"])).toBe(false);
		expect(isStandalone("d:child", ["d:child", "d:elsewhere"])).toBe(true);
	});
});
