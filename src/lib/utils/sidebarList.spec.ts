import { describe, expect, it } from "vitest";
import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";
import type { ConvSidebar } from "#lib/types/ConvSidebar.ts";
import { buildSidebarList, type SidebarMachine, type SidebarRow } from "./sidebarList";

const NOW = new Date(2026, 11, 23, 15, 0);
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);

const chat = (id: string, hours: number, extra: Partial<ConvSidebar> = {}): ConvSidebar => ({
	id,
	title: `Chat ${id}`,
	updatedAt: ago(hours),
	lastActivityAt: ago(hours),
	...extra,
});
const session = (id: string, hours: number, extra: Partial<CodeAgentSession> = {}) =>
	({
		id,
		title: `Session ${id}`,
		workspaceId: "w1",
		state: "idle",
		updatedAt: ago(hours).toISOString(),
		...extra,
	}) as CodeAgentSession;
const machine = (agents: CodeAgentSession[], id = "d1"): SidebarMachine => ({
	id,
	name: "box",
	online: true,
	cloud: false,
	agents,
	workspaces: [],
});

const build = (input: Partial<Parameters<typeof buildSidebarList>[0]>) =>
	buildSidebarList({
		chats: [],
		chatsComplete: true,
		machines: [],
		standalone: () => true,
		now: NOW,
		...input,
	});
const keys = (rows: SidebarRow[]) => rows.map((row) => row.key);

describe("buildSidebarList", () => {
	it("merges chats and sessions, newest first, under the date headings", () => {
		const rows = build({
			chats: [chat("a", 1), chat("b", 72)],
			machines: [machine([session("s", 2), session("t", 100)])],
		});
		expect(keys(rows)).toEqual([
			"group:today",
			"conv:a",
			"agent:d1:s",
			"group:week",
			"conv:b",
			"agent:d1:t",
		]);
	});

	it("lists project chats too", () => {
		const rows = build({ chats: [chat("a", 1, { projectId: "p" })] });
		expect(keys(rows)).toEqual(["group:today", "conv:a"]);
	});

	it("files a chat by its last activity, else its last write", () => {
		const rows = build({
			chats: [chat("a", 1, { lastActivityAt: undefined }), chat("b", 1, { updatedAt: ago(500) })],
		});
		expect(keys(rows)).toEqual(["group:today", "conv:a", "conv:b"]);
	});

	it("leaves out sessions that are not standalone", () => {
		const rows = build({
			machines: [machine([session("mine", 1), session("chats", 1)])],
			standalone: (key) => key === "d1:mine",
		});
		expect(keys(rows)).toEqual(["group:today", "agent:d1:mine"]);
	});

	it("lists only sessions of the last 30 days, and never a subagent", () => {
		const rows = build({
			machines: [
				machine([
					session("new", 24 * 29),
					session("old", 24 * 31),
					session("child", 1, { parentId: "new" }),
				]),
			],
		});
		expect(rows.filter((row) => row.kind === "session").map((row) => row.key)).toEqual([
			"agent:d1:new",
		]);
	});

	it("lists a session once when its folder is registered twice", () => {
		const rows = build({
			machines: [machine([session("s", 1), session("s", 1, { workspaceId: "w2" })])],
		});
		expect(keys(rows)).toEqual(["group:today", "agent:d1:s"]);
	});

	it("keeps the same session id on two computers apart", () => {
		const rows = build({
			machines: [machine([session("s", 1)]), machine([session("s", 2)], "d2")],
		});
		expect(keys(rows)).toEqual(["group:today", "agent:d1:s", "agent:d2:s"]);
	});

	it("holds back sessions older than the oldest loaded chat while pages remain", () => {
		const input = {
			chats: [chat("a", 1), chat("b", 10)],
			machines: [machine([session("in", 5), session("out", 20)])],
		};
		expect(keys(build({ ...input, chatsComplete: false }))).not.toContain("agent:d1:out");
		expect(keys(build({ ...input, chatsComplete: false }))).toContain("agent:d1:in");
		expect(keys(build(input))).toContain("agent:d1:out");
	});

	it("is empty with nothing to list", () => {
		expect(build({})).toEqual([]);
	});
});

describe("buildSidebarList with more chat pages", () => {
	it("never holds back a session that needs the user", () => {
		const rows = build({
			chats: [chat("a", 1)],
			chatsComplete: false,
			machines: [machine([session("waits", 100), session("idle", 100)])],
			needsYou: (_, id) => id === "waits",
		});
		expect(keys(rows)).toContain("agent:d1:waits");
		expect(keys(rows)).not.toContain("agent:d1:idle");
	});

	it("still leaves a session older than the window to Computers", () => {
		const rows = build({
			machines: [machine([session("old", 31 * 24)])],
			needsYou: () => true,
		});
		expect(rows).toEqual([]);
	});

	it("asks about a session with the ones it came from", () => {
		const chains: string[][] = [];
		build({
			machines: [
				machine([
					session("root", 1),
					session("child", 1, { spawnedBy: { sessionId: "root", title: "r" } }),
				]),
			],
			standalone: (_, chain) => {
				chains.push(chain);
				return true;
			},
		});
		expect(chains).toContainEqual(["d1:child", "d1:root"]);
	});
});
