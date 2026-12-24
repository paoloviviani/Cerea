import { describe, expect, it, vi, afterEach } from "vitest";
import {
	fetchAgentHistory,
	fetchSubagentTimeline,
	listPendingApprovals,
	respondPermission,
	respondQuestion,
} from "#lib/codeApi.ts";
import {
	answerCodePermission,
	answerCodeQuestion,
	isAnsweredInPanel,
	watchCodeAsks,
	type CodePermissionAsk,
	type CodeQuestionAsk,
} from "#lib/stores/codeAsks.svelte.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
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

const ask = (kind: string, id: string, agentId: string) => ({
	id,
	agentId,
	rootAgentId: "root",
	workspaceId: "ws",
	agentTitle: "Title",
	kind,
	actions: [
		{ action: "decline" },
		{ action: "accept", content: { shown: `digest-${id}`, scope: "once" } },
	],
	web: { request: { id, tool: "bash" } },
});

const message = (id: string, role: string, text: string) => ({
	id,
	role,
	createdAt: "2026-01-01T00:00:00.000Z",
	files: [],
	updates: [],
	parts: [{ id: `${id}-p`, type: "text", text, complete: true }],
});

describe("the panel's asks over /api/v3", () => {
	it("lists them as its cards take them, every page, with what was shown", async () => {
		const sent = server(
			{ body: { items: [ask("tool", "p1", "child")], nextCursor: "c" } },
			{ body: { items: [ask("question", "q1", "root")], nextCursor: null } }
		);
		const { permissions, questions } = await listPendingApprovals("d1");
		expect(sent).toHaveLength(2);
		expect(sent[1].url).toContain("cursor=c");
		expect(permissions).toEqual([
			{
				sessionId: "child",
				rootId: "root",
				sessionTitle: "Title",
				workspaceId: "ws",
				request: { id: "p1", tool: "bash", shown: "digest-p1" },
			},
		]);
		expect(questions[0]).toMatchObject({ sessionId: "root", request: { shown: "digest-q1" } });
		expect(questions[0].rootId).toBeUndefined();
	});

	it("allows with the scope, the ticket and the digest, as the asking session", async () => {
		const sent = server({ status: 204 }, { status: 204 });
		await respondPermission("d1", "root", "p1", "always", "child", "t", "digest");
		await respondPermission("d1", "root", "p2", "reject");
		expect(sent.map((s) => s.body)).toEqual([
			{
				computerId: "d1",
				agentId: "child",
				id: "p1",
				action: "accept",
				content: { scope: "always", shown: "digest", ticket: "t" },
			},
			{ computerId: "d1", agentId: "root", id: "p2", action: "decline" },
		]);
	});

	it("answers a question by its fields, and declines without any", async () => {
		const sent = server({ status: 204 }, { status: 204 });
		await respondQuestion("d1", "a", "q1", "accept", [["A"], ["C", "D"]], undefined, "digest");
		await respondQuestion("d1", "a", "q1", "decline", undefined, undefined, "digest");
		expect(sent.map((s) => s.body)).toEqual([
			{
				computerId: "d1",
				agentId: "a",
				id: "q1",
				action: "accept",
				content: { shown: "digest", q0: ["A"], q1: ["C", "D"] },
			},
			{ computerId: "d1", agentId: "a", id: "q1", action: "decline" },
		]);
	});

	it("says an ask already answered is that, and sends a changed one no second time", async () => {
		const problem = (code: string) => ({ status: 409, body: { status: 409, code, detail: code } });
		const sent = server(problem("already_answered"), problem("approval_changed"));
		expect(await respondPermission("d1", "a", "p", "once")).toEqual({
			ok: true,
			alreadyResolved: true,
		});
		await expect(respondPermission("d1", "a", "p", "once")).rejects.toMatchObject({
			code: "approval_changed",
			message: expect.stringContaining("changed after it was shown"),
		});
		expect(sent).toHaveLength(2);
	});
});

describe("the chat's cards over /api/v3", () => {
	const row = {
		key: "k",
		deviceId: "d1",
		deviceName: "Mac",
		sessionId: "child",
		rootId: "root",
		workspaceId: "ws",
		sessionTitle: "T",
	};

	it("answers with what the card showed, in the asking sub-agent's name", async () => {
		const sent = server({ status: 204 }, { status: 204 });
		await answerCodePermission(
			{
				...row,
				kind: "permission",
				request: { id: "p1", shown: "d" },
			} as unknown as CodePermissionAsk,
			"accept"
		);
		await answerCodeQuestion(
			{
				...row,
				kind: "question",
				request: { id: "q1", shown: "e" },
			} as unknown as CodeQuestionAsk,
			"accept",
			{ q1: ["C", "D"], q0: "A" }
		);
		expect(sent.map((s) => s.body)).toEqual([
			{
				computerId: "d1",
				agentId: "child",
				id: "p1",
				action: "accept",
				content: { scope: "once", shown: "d" },
			},
			{
				computerId: "d1",
				agentId: "child",
				id: "q1",
				action: "accept",
				content: { shown: "e", q0: ["A"], q1: ["C", "D"] },
			},
		]);
	});

	it("takes the panel's asks from the transcript's frames", async () => {
		async function* stream(): AsyncGenerator<AgentStreamUpdate> {
			yield {
				type: "transcript",
				messages: [],
				asks: [
					{
						type: "elicitation",
						subtype: "request",
						request: { elicitationId: "p1", message: "" },
					} as never,
				],
			};
			yield { type: "historyDone" };
			yield { type: "historyDone" };
		}
		const watched = watchCodeAsks("d1", "a1", stream());
		await watched.next();
		await watched.next();
		await watched.next();
		expect(isAnsweredInPanel("d1", "a1", "p1")).toBe(true);
		await watched.return(undefined);
	});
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

	const newest = (ids: string[], before?: string) => ({
		body: {
			items: ids.map((id) => message(id, "assistant", `${id}.`)),
			hasMore: before !== undefined,
			...(before ? { before } : {}),
		},
	});
	const top = { body: { items: [message("u1", "user", "Go")], hasMore: false } };
	const failed = { status: 502, body: { code: "upstream_error", detail: "No." } };
	const shown = (updates: AgentStreamUpdate[]) =>
		updates.flatMap((u) =>
			u.type === "transcript" ? u.messages.map((x) => x.message.content) : []
		);

	it("reads only the newest page of a sub-agent again", async () => {
		const sent = server(newest(["a1"], "a1"), top, newest(["a1", "a2"], "a1"));
		const held = {};
		await fetchSubagentTimeline("d1", "root", "child", { held });
		const { updates } = await fetchSubagentTimeline("d1", "root", "child", { held });
		expect(sent).toHaveLength(3);
		expect(shown(updates)).toEqual(["Go", "a1.a2."]);
	});

	it("keeps what it has of a sub-agent when an older page fails, and asks for it again", async () => {
		const sent = server(newest(["a1"], "a1"), failed, newest(["a1"], "a1"), top);
		const held: { before?: string } = {};
		const first = await fetchSubagentTimeline("d1", "root", "child", { held });
		expect(shown(first.updates)).toEqual(["a1."]);
		expect(held.before).toBe("a1");
		const second = await fetchSubagentTimeline("d1", "root", "child", { held });
		expect(shown(second.updates)).toEqual(["Go", "a1."]);
		expect(sent).toHaveLength(4);
		expect(held.before).toBeUndefined();
	});

	it("reads no further than the first prompt it meets to count a sub-agent's turns", async () => {
		const sent = server({
			body: { items: [message("u2", "user", "More")], hasMore: true, before: "u2" },
		});
		const { updates } = await fetchSubagentTimeline("d1", "root", "child", { turnsOnly: true });
		expect(sent).toHaveLength(1);
		expect(userTurns(updates)).toBe(2);
	});
});
