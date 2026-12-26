import { describe, expect, it } from "vitest";
import { pendingSessions, waitingSessions, type StartMachine } from "./agentsStart";
import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";

const session = (id: string, minute: number, extra: Partial<CodeAgentSession> = {}) =>
	({
		id,
		title: id,
		workspaceId: "w1",
		state: "idle",
		updatedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
		...extra,
	}) as CodeAgentSession;

const machine = (agents: CodeAgentSession[], online = true): StartMachine => ({
	id: "d1",
	name: "Laptop",
	online,
	agents,
	workspaces: [{ id: "w1", name: "site", path: "/w/site", isGitRepo: false }],
});

const ids = (rows: { session: CodeAgentSession }[]) => rows.map((r) => r.session.id);

describe("waitingSessions", () => {
	it("keeps those that wait for an answer, newest first, without subagents", () => {
		const waiting = waitingSessions(
			[
				machine([
					session("old", 1),
					session("run", 2, { state: "running" }),
					session("ask", 3, { state: "waiting-permission" }),
					session("question", 4),
					session("child", 5, { parentId: "run" }),
				]),
			],
			new Set(["d1:question"])
		);
		expect(ids(waiting)).toEqual(["question", "ask"]);
		expect(waiting[0].workspace?.name).toBe("site");
	});

	it("does not trust an offline machine's waiting state", () => {
		expect(
			waitingSessions(
				[machine([session("ask", 1, { state: "waiting-permission" })], false)],
				new Set(["d1:ask"])
			)
		).toEqual([]);
	});

	it("lists a session once when its folder is registered twice on the computer", () => {
		const state = { state: "waiting-permission" } as Partial<CodeAgentSession>;
		const waiting = waitingSessions(
			[machine([session("ask", 1, state), session("ask", 1, { ...state, workspaceId: "w2" })])],
			new Set()
		);
		expect(ids(waiting)).toEqual(["ask"]);
	});
});

describe("pendingSessions", () => {
	it("lists a session as waiting when its subagent asks", () => {
		const pending = pendingSessions([{ deviceId: "d1", sessionId: "child", rootId: "root" }]);
		const waiting = waitingSessions(
			[machine([session("root", 1), session("child", 2, { parentId: "root" })])],
			pending
		);
		expect(ids(waiting)).toEqual(["root"]);
	});
});
