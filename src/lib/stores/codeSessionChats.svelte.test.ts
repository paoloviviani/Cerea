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
	clearSessionChats,
	isStandalone,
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
});
