import { agentSessionsOf } from "./agentSessionsOf";
import { describe, it, expect } from "vitest";
import { collectAgentSessions } from "./agentSessions";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";

function card(over: Record<string, unknown> = {}): MessageUpdate {
	return {
		type: MessageUpdateType.AgentSession,
		action: "started",
		deviceId: "d1",
		workspaceId: "w1",
		sessionId: "s1",
		title: "Fix login",
		labels: { device: "Laptop", workspace: "cerea" },
		...over,
	} as MessageUpdate;
}

describe("collectAgentSessions", () => {
	it("lists only the sessions the conversation's own messages carry", () => {
		expect(collectAgentSessions([{ updates: [] }, {}])).toEqual([]);
		const rows = collectAgentSessions([
			{ updates: [{ type: MessageUpdateType.Title, title: "x" } as MessageUpdate, card()] },
		]);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ sessionId: "s1", device: "Laptop", workspace: "cerea" });
	});

	it("keeps one row per session, with the newest title and the last prompt's time", () => {
		const rows = collectAgentSessions([
			{ updates: [card()], createdAt: new Date("2026-12-01T10:00:00Z") },
			{
				updates: [card({ action: "prompted", title: "Fix login, again" })],
				createdAt: new Date("2026-12-03T10:00:00Z"),
			},
		]);
		expect(rows).toHaveLength(1);
		expect(rows[0].title).toBe("Fix login, again");
		expect(rows[0].at).toBe("2026-12-03T10:00:00.000Z");
	});

	it("tells two sessions on different computers apart, newest first", () => {
		const rows = collectAgentSessions([
			{ updates: [card()], createdAt: new Date("2026-12-01T10:00:00Z") },
			{
				updates: [card({ deviceId: "d2", sessionId: "s1" })],
				createdAt: new Date("2026-12-02T10:00:00Z"),
			},
		]);
		expect(rows.map((r) => r.deviceId)).toEqual(["d2", "d1"]);
	});

	it("does not count the chat being told a session ended as a prompt", () => {
		const rows = collectAgentSessions([
			{ updates: [card()], createdAt: new Date("2026-12-01T10:00:00Z") },
			{ updates: [card({ action: "ended" })], createdAt: new Date("2026-12-05T10:00:00Z") },
		]);
		expect(rows[0].at).toBe("2026-12-01T10:00:00.000Z");
	});

	it("tells a session the chat started from one it only sent a message to, for good", () => {
		const rows = collectAgentSessions([
			{ updates: [card(), card({ action: "prompted", sessionId: "s2" })] },
			{ updates: [card({ action: "prompted" }), card({ action: "ended", sessionId: "s2" })] },
		]);
		expect(rows.map((r) => [r.sessionId, r.started])).toEqual([
			["s1", true],
			["s2", false],
		]);
	});

	it("has no row for a session the chat deleted", () => {
		const messages = [
			{ updates: [card()], createdAt: new Date("2026-12-01T10:00:00Z") },
			{ updates: [card({ action: "deleted" })], createdAt: new Date("2026-12-05T10:00:00Z") },
		];
		expect(collectAgentSessions(messages)).toEqual([]);
		expect(agentSessionsOf(messages as never)).toEqual([]);
	});
});
