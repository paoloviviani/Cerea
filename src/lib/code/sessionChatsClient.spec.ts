/** The sidebar's session-to-chat links over `/api/v3/agents/conversations`, client and store. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { listSessionChats } from "#lib/codeApi.ts";
import { codeReauth, resetCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import {
	clearSessionChats,
	isStandalone,
	noteSessions,
	sessionChats,
	sessionsOfChat,
} from "#lib/stores/codeSessionChats.svelte.ts";
import { answers, problem, stubFetch } from "./__tests__/fetch.ts";

afterEach(() => {
	clearSessionChats();
	resetCodeReauth();
	vi.unstubAllGlobals();
});

const item = (agentId: string) => ({ computerId: "d1", agentId, conversationId: "c1" });

describe("the session-to-chat links", () => {
	it("are read to the last page", async () => {
		const calls = stubFetch(
			answers({ items: [item("a")], nextCursor: "n" }),
			answers({ items: [item("b")], nextCursor: null })
		);
		expect(await listSessionChats()).toEqual({
			links: [
				{ deviceId: "d1", sessionId: "a", conversationId: "c1" },
				{ deviceId: "d1", sessionId: "b", conversationId: "c1" },
			],
		});
		expect(calls[0].url).toBe("/api/v3/agents/conversations?limit=500");
		expect(calls[1].url).toContain("cursor=n");
		expect(calls[0].signal).toBeInstanceOf(AbortSignal);
	});

	it("reach the sidebar's store under computer and session", async () => {
		stubFetch(answers({ items: [item("a")], nextCursor: null }));
		noteSessions(["d1:a", "d1:other"]);
		await vi.waitFor(() => expect(sessionsOfChat("c1")).toEqual(["d1:a"]));
		expect(isStandalone("d1:a")).toBe(false);
		expect(isStandalone("d1:other")).toBe(true);
	});

	it("show sessions on their own when a later page fails, keeping what was read before", async () => {
		sessionChats.links = { "d1:old": "c0" };
		stubFetch(
			answers({ items: [item("a")], nextCursor: "n" }),
			problem(500, "internal", "Something went wrong.")
		);
		noteSessions(["d1:a"]);
		await vi.waitFor(() => expect(sessionChats.failed).toBe(true));
		expect(sessionChats.links).toEqual({ "d1:old": "c0" });
		expect(isStandalone("d1:a")).toBe(true);
	});

	it("flag a sign-in that is too old", async () => {
		stubFetch(problem(401, "reauth_required", "Your sign-in is too old for this."));
		await expect(listSessionChats()).rejects.toMatchObject({ status: 401 });
		expect(codeReauth.required).toBe(true);
	});
});
