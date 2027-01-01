import { describe, expect, it } from "vitest";
import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";
import { liveSessionIds, recentFirst } from "./sessionMark";

const session = (id: string, over: Partial<CodeAgentSession> = {}) =>
	({ id, state: "idle", updatedAt: "2026-01-01T00:00:00Z", ...over }) as CodeAgentSession;

describe("liveSessionIds", () => {
	it("names what works or waits, and what it came from", () => {
		const live = liveSessionIds(
			"d1",
			[
				session("quiet"),
				session("parent"),
				session("sub", { parentId: "parent", state: "running" }),
				session("asked"),
				session("waits", { state: "waiting-permission" }),
			],
			new Set(["d1:asked"])
		);
		expect([...live].sort()).toEqual(["asked", "parent", "sub", "waits"]);
	});
});

describe("recentFirst", () => {
	it("takes the newest, then only what is kept", () => {
		const items = [1, 2, 3, 4, 5].map((n) => session(`s${n}`, { updatedAt: `2026-01-0${n}` }));
		const shown = recentFirst(
			items,
			(x) => x.updatedAt,
			2,
			(x) => x.id === "s1"
		);
		expect(shown.map((x) => x.id)).toEqual(["s5", "s4", "s1"]);
	});
});
