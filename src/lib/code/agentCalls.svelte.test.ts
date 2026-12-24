import { describe, expect, it, vi, afterEach } from "vitest";
import { fetchAgentHistory, fetchSubagentTimeline } from "#lib/codeApi.ts";
import { userTurns } from "#lib/utils/firstTurnSubagent.ts";

interface Sent {
	url: string;
	body: unknown;
}

/** Answers each call in turn, keeping what was sent. */
function server(...answers: Array<{ status?: number; body?: unknown }>) {
	const sent: Sent[] = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		sent.push({
			url: String(input),
			body: init?.body ? (JSON.parse(init.body as string) as unknown) : undefined,
		});
		const { status = 200, body } = answers.shift() ?? {};
		return new Response(body === undefined ? null : JSON.stringify(body), { status });
	});
	return sent;
}

afterEach(() => vi.unstubAllGlobals());

const message = (id: string, role: string, text: string) => ({
	id,
	role,
	createdAt: "2026-01-01T00:00:00.000Z",
	files: [],
	updates: [],
	parts: [{ id: `${id}-p`, type: "text", text, complete: true }],
});

describe("the panel's pages over /api/v3", () => {
	it("gives an older page as frames, with its cursor", async () => {
		const sent = server({
			body: { items: [message("u1", "user", "Go")], hasMore: true, before: "u1" },
		});
		const page = await fetchAgentHistory("d1", "a", "a9", 40);
		expect(sent[0].url).toContain("/api/v3/agents/messages?computerId=d1&agentId=a&before=a9");
		expect(page).toMatchObject({ hasMore: true, before: "u1" });
		expect(page.updates.map((u) => u.type)).toEqual(["transcript"]);
	});

	it("reads a sub-agent's whole transcript, its turn still running", async () => {
		const sent = server(
			{
				body: {
					items: [message("a1", "assistant", "Two.")],
					hasMore: true,
					before: "a1",
					web: { turn: { state: "running", serverNow: 1 } },
				},
			},
			{ body: { items: [message("u1", "user", "Go")], hasMore: false } }
		);
		const { updates } = await fetchSubagentTimeline("d1", "root", "child");
		expect(sent[1].url).toContain("agentId=child&before=a1");
		const frame = updates.find((u) => u.type === "transcript");
		expect(frame?.messages.map((x) => x.message.content)).toEqual(["Go", "Two."]);
		expect(frame?.messages[1].message.updates?.at(-1)).toMatchObject({ state: "running" });
		expect(userTurns(updates)).toBe(1);
	});
});
