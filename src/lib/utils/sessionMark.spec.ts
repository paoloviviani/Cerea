import { describe, expect, it } from "vitest";
import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";
import { sessionMark, strongestMark, topLevelSessions } from "./sessionMark";

const session = (id: string, extra: Partial<CodeAgentSession> = {}) =>
	({ id, title: id, workspaceId: "w", state: "idle", ...extra }) as CodeAgentSession;

const mark = (
	s: CodeAgentSession | undefined,
	opts: { online?: boolean; pending?: string[]; agents?: CodeAgentSession[] } = {}
) =>
	sessionMark({
		deviceId: "d",
		sessionId: s?.id ?? "s",
		online: opts.online ?? true,
		session: s,
		agents: opts.agents ?? (s ? [s] : []),
		pending: new Set(opts.pending ?? []),
	});

describe("sessionMark", () => {
	it("needs you when the tree says so", () => {
		expect(mark(session("s", { state: "waiting-permission" }))).toBe("needs-you");
	});

	it("needs you when an ask of it is pending, even while the tree says running or lacks it", () => {
		expect(mark(session("s", { state: "running" }), { pending: ["d:s"] })).toBe("needs-you");
		expect(mark(undefined, { pending: ["d:s"] })).toBe("needs-you");
		expect(mark(undefined, { pending: ["other:s"] })).toBeNull();
	});

	it("needs you when a subagent under it waits", () => {
		const root = session("s", { state: "running" });
		const child = session("c", { parentId: "s", state: "waiting-permission" });
		expect(mark(root, { agents: [root, child] })).toBe("needs-you");
		expect(mark(session("s", { childSummary: { children: 1, running: 0, waiting: 1 } }))).toBe(
			"needs-you"
		);
	});

	it("works while it runs, and has nothing to say otherwise", () => {
		expect(mark(session("s", { state: "running" }))).toBe("working");
		expect(mark(session("s"))).toBeNull();
		expect(mark(session("s", { state: "error" }))).toBeNull();
	});

	it("has no mark on an offline computer", () => {
		expect(
			mark(session("s", { state: "waiting-permission" }), { online: false, pending: ["d:s"] })
		).toBeNull();
	});

	it("shows waiting over working for several sessions", () => {
		expect(strongestMark(["working", null, "needs-you"])).toBe("needs-you");
		expect(strongestMark([null, "working"])).toBe("working");
		expect(strongestMark([null])).toBeNull();
	});

	it("lists each top-level session once", () => {
		const list = topLevelSessions([
			session("a"),
			session("a", { workspaceId: "w2" }),
			session("b", { parentId: "a" }),
		]);
		expect(list.map((s) => [s.id, s.workspaceId])).toEqual([["a", "w"]]);
	});
});
