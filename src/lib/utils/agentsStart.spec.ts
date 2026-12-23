import { describe, expect, it } from "vitest";
import { groupSessions, pendingSessions, START_RECENT_MAX, type StartMachine } from "./agentsStart";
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

describe("groupSessions", () => {
	it("groups by what a session needs, newest first, without subagents", () => {
		const groups = groupSessions(
			[
				machine([
					session("old", 1),
					session("run", 2, { state: "running" }),
					session("ask", 3, { state: "waiting-permission" }),
					session("question", 4),
					session("child", 5, { parentId: "run" }),
					session("new", 6),
				]),
			],
			new Set(["d1:question"])
		);
		expect(ids(groups.waiting)).toEqual(["question", "ask"]);
		expect(ids(groups.working)).toEqual(["run"]);
		expect(ids(groups.recent)).toEqual(["new", "old"]);
		expect(groups.recent[0].workspace?.name).toBe("site");
	});

	it("does not trust an offline machine's running or waiting state", () => {
		const groups = groupSessions(
			[machine([session("run", 1, { state: "running" })], false)],
			new Set(["d1:run"])
		);
		expect(groups.waiting).toEqual([]);
		expect(groups.working).toEqual([]);
		expect(ids(groups.recent)).toEqual(["run"]);
	});

	it("caps the recent group only", () => {
		const many = Array.from({ length: 25 }, (_, i) => session(`s${i}`, i));
		expect(groupSessions([machine(many)], new Set()).recent).toHaveLength(START_RECENT_MAX);
	});
});

describe("pendingSessions", () => {
	it("lists a session as waiting when its subagent asks", () => {
		const pending = pendingSessions([{ deviceId: "d1", sessionId: "child", rootId: "root" }]);
		const groups = groupSessions(
			[machine([session("root", 1), session("child", 2, { parentId: "root" })])],
			pending
		);
		expect(ids(groups.waiting)).toEqual(["root"]);
	});
});
