/** The panel's session calls to `/api/v3/agents`: what is sent, and what the screens get back. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CodeApiError,
	compactAgent,
	createAgent,
	deleteAgent,
	dequeueAgentMessage,
	getAgent,
	getAgentChanges,
	getPermissionRules,
	getReviewMarks,
	handoffAgent,
	listAgentCommands,
	listAgents,
	listProviderModels,
	previewRevert,
	runAgentCommand,
	sendFollowUp,
	setAgentModel,
	setPermissionMode,
	unrevertAgent,
} from "#lib/codeApi.ts";
import { codeReauth, resetCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import type { AgentMessage } from "#lib/api/v3/agentTimeline.ts";
import { answers, problem, stubFetch } from "./__tests__/fetch.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	resetCodeReauth();
});

const agent = (id: string, more: Record<string, unknown> = {}) => ({
	id,
	workspaceId: "w1",
	engineId: "opencode",
	title: id,
	state: "idle",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-02T00:00:00.000Z",
	modeId: null,
	modelId: null,
	effort: null,
	staleDeny: false,
	stalePolicy: false,
	stopped: false,
	...more,
});

const none = () => new Response(null, { status: 204 });

describe("the session list", () => {
	it("reads every page and says when it is not known to be whole", async () => {
		const calls = stubFetch(
			answers({ items: [agent("a")], nextCursor: "n", complete: false }),
			answers({ items: [agent("b")], nextCursor: null, complete: true })
		);
		const list = await listAgents("d1");
		expect(list.agents.map((row) => row.id)).toEqual(["a", "b"]);
		expect(list.complete).toBe(false);
		expect(calls[1].url).toContain("cursor=n");
	});

	it("puts the last used first, whatever the order of the pages", async () => {
		const used = (id: string, day: number) => agent(id, { updatedAt: `2026-01-0${day}T00:00:00Z` });
		stubFetch(
			answers({ items: [used("a", 2), used("b", 4)], nextCursor: "n", complete: true }),
			answers({ items: [used("c", 3)], nextCursor: null, complete: true })
		);
		expect((await listAgents("d1")).agents.map((row) => row.id)).toEqual(["b", "c", "a"]);
	});

	it("gives a row the words the tree reads", async () => {
		stubFetch(
			answers({
				items: [
					agent("a", {
						state: "waiting_approval",
						permissions: "auto",
						stopped: true,
						subagents: { total: 2, running: 1, waiting: 1 },
						startedBy: { agentId: "p", title: "Parent" },
					}),
				],
				nextCursor: null,
				complete: true,
			})
		);
		const list = await listAgents("d1");
		expect(list).not.toHaveProperty("complete");
		expect(list.agents[0]).toMatchObject({
			provider: "opencode",
			state: "waiting-permission",
			permissionMode: "ask",
			autoClasses: {},
			cancelled: true,
			parentId: null,
			childSummary: { children: 2, running: 1, waiting: 1 },
			spawnedBy: { sessionId: "p", title: "Parent" },
		});
	});
});

describe("reads", () => {
	it("keeps the empty folder of a session whose folder is gone", async () => {
		stubFetch(answers({ agent: agent("a"), enrollmentExpired: true }));
		expect(await getAgent("d1", "a")).toMatchObject({ cwd: "", enrollmentExpired: true });
	});

	it("asks for the turn's changes, or the session's", async () => {
		const answer = {
			source: "git",
			scope: "turn",
			running: false,
			since: "2026-01-01T00:00:00.000Z",
			truncated: false,
			computerOutdated: true,
			files: [{ path: "a", oldText: "", newText: "x", binary: false }],
		};
		const calls = stubFetch(answers(answer), answers(answer));
		const turn = await getAgentChanges("d1", "a", "m1");
		expect(turn).toMatchObject({ since: 1767225600000, legacy: true });
		expect(turn.files[0]).toEqual({ path: "a", oldText: "", newText: "x" });
		await getAgentChanges("d1", "a");
		expect(calls[0].url).toContain("scope=turn&messageId=m1");
		expect(calls[1].url).toContain("scope=session");
	});

	it("merges the pages of review marks by path", async () => {
		const mark = { pair: "p", kept: true, deleted: false, keptHunks: [], reverted: [] };
		stubFetch(
			answers({ items: [{ path: "a", ...mark }], nextCursor: "n" }),
			answers({ items: [{ path: "b", ...mark }], nextCursor: null })
		);
		expect(Object.keys((await getReviewMarks("d1", "a1", "session")).marks)).toEqual(["a", "b"]);
	});

	it("drops what a model does not say", async () => {
		stubFetch(
			answers({
				items: [{ id: "m", label: "M", isDefault: false, images: false, efforts: [] }],
				hidden: 1,
			})
		);
		expect(await listProviderModels("d1", "acp:@x/y")).toEqual({
			models: [{ id: "m", label: "M" }],
			hidden: 1,
		});
	});

	it("maps a slash command and the permission rules", async () => {
		stubFetch(
			answers({
				items: [
					{
						name: "t",
						source: "command",
						hints: [],
						modeId: "plan",
						subtask: false,
						shellSnippets: [],
						fileRefs: [],
					},
				],
			}),
			answers({
				permissions: "ask",
				rules: [],
				ceiling: {},
				exceptions: [{ id: "e", agentId: "a1" }],
			})
		);
		expect((await listAgentCommands("d1", "a1")).commands).toEqual([
			{ name: "t", source: "command", hints: [], agent: "plan" },
		]);
		expect(await getPermissionRules("d1", "a1")).toMatchObject({
			mode: "ask",
			savedApprovals: [{ id: "e", sessionId: "a1" }],
		});
	});
});

describe("changes", () => {
	it("sends one setting at a time, and nothing for no model", async () => {
		const calls = stubFetch(none(), none());
		await setPermissionMode("d1", "a1", "ask", { auto: true });
		await unrevertAgent("d1", "a1").catch(() => {});
		expect(calls[0]).toMatchObject({
			method: "PATCH",
			body: { computerId: "d1", agentId: "a1", permissions: "auto" },
		});
		expect(calls[1].body).toEqual({ computerId: "d1", agentId: "a1", messageId: null });
		await setAgentModel("d1", "a1", null);
		expect(calls).toHaveLength(2);
	});

	it("asks which files a rollback would restore", async () => {
		const calls = stubFetch(answers({ files: ["a.txt"] }), problem(400, "invalid_request", "No."));
		expect(await previewRevert("d1", "a1", "m1")).toEqual({ files: ["a.txt"] });
		expect(calls[0]).toMatchObject({
			method: "POST",
			body: { computerId: "d1", agentId: "a1", messageId: "m1" },
		});
		expect(calls[0].url).toContain("/api/v3/agents/revert/preview");
		await expect(previewRevert("d1", "a1", "m1")).rejects.toThrow("No.");
	});

	it("deletes over one address, and creates in plan mode", async () => {
		const calls = stubFetch(none(), answers({ agent: agent("n") }, 201));
		await deleteAgent("d1", "a1");
		expect(calls[0]).toMatchObject({
			method: "DELETE",
			url: "/api/v3/agents?computerId=d1&agentId=a1",
		});
		expect((await createAgent("d1", { workspaceId: "w1" })).agent.id).toBe("n");
		expect(calls[1].body).toMatchObject({ modeId: "plan" });
	});

	it("names the other computer of a handoff", async () => {
		const calls = stubFetch(answers({ computerId: "d2", agent: agent("n") }, 201));
		const answer = await handoffAgent("d1", "a1", {
			prompt: "p",
			carry: true,
			targetDevice: "d2",
		});
		expect(answer.deviceId).toBe("d2");
		expect(calls[0].body).toMatchObject({ targetComputerId: "d2" });
	});
});

describe("refusals read as they did", () => {
	it.each([
		["not_supported_by_computer", 409, 404],
		["computer_offline", 409, 502],
		["computer_did_not_answer", 504, 502],
		["conflict", 409, 409],
		["refused_by_computer", 403, 403],
	])("%s keeps the status the screens branch on", async (code, status, old) => {
		stubFetch(problem(status, code, "Why."));
		await expect(compactAgent("d1", "a1")).rejects.toMatchObject({
			status: old,
			message: "Why.",
		});
	});

	it.each([
		[
			"computer_not_confirmed",
			"That computer is not confirmed yet.",
			"That device is not paired yet.",
		],
		["not_found", "No such computer.", "No such paired device."],
		["not_found", "No such session.", "No such session."],
	])("%s says the panel's sentence", async (code, detail, message) => {
		stubFetch(problem(409, code, detail));
		await expect(dequeueAgentMessage("d1", "a1", "m")).rejects.toMatchObject({ message });
	});

	it("hides the panel on a stale sign-in", async () => {
		stubFetch(problem(401, "reauth_required", "x"));
		await expect(listAgents("d1")).rejects.toBeInstanceOf(CodeApiError);
		expect(codeReauth.required).toBe(true);
	});
});

describe("a send whose answer was lost", () => {
	/** A session's messages: `id` is the engine's own, `messageId` the sender's. */
	const arrived = (...ids: string[]) =>
		answers({
			items: ids.map((messageId): AgentMessage => ({
				id: `engine-${messageId}`,
				role: "user",
				createdAt: "2026-01-01T00:00:00.000Z",
				parts: [],
				files: [],
				children: [],
				updates: [],
				messageId,
			})),
		});
	const lost = () => problem(504, "computer_did_not_answer", "No answer.");

	it("has succeeded when the session holds the message, and is not sent again", async () => {
		const calls = stubFetch(lost(), arrived("m0", "m1"));
		await expect(sendFollowUp("d1", "a1", "hi", "m1")).resolves.toEqual({ ok: true });
		expect(calls.map((c) => c.method)).toEqual(["POST", "GET"]);
	});

	it("fails with the first answer when the session does not hold it", async () => {
		const calls = stubFetch(lost(), arrived("m0"));
		await expect(sendFollowUp("d1", "a1", "hi", "m1")).rejects.toMatchObject({
			message: "No answer.",
		});
		expect(calls).toHaveLength(2);
	});

	it("is not looked for when the computer surely refused it", async () => {
		const calls = stubFetch(problem(409, "computer_offline", "Offline."));
		await expect(sendFollowUp("d1", "a1", "hi", "m1")).rejects.toThrow("Offline.");
		expect(calls).toHaveLength(1);
	});

	it("gives a command an id it can be found by", async () => {
		const calls = stubFetch(answers({ messageId: "x" }, 202));
		await runAgentCommand("d1", "a1", { name: "t", arguments: "" });
		expect(calls[0].body).toMatchObject({
			command: { name: "t", arguments: "" },
			messageId: expect.any(String),
		});
	});

	it("says whether the text was pasted, for a message and for a command", async () => {
		const calls = stubFetch(answers({ messageId: "x" }, 202), answers({ messageId: "y" }, 202));
		await sendFollowUp("d1", "a1", "hi", "m1", [], true);
		await runAgentCommand("d1", "a1", { name: "t", arguments: "", pasted: false });
		expect(calls[0].body).toMatchObject({ text: "hi", pasted: true });
		expect(calls[1].body).toMatchObject({ pasted: false });
		expect(calls[1].body).not.toHaveProperty("command.pasted");
	});

	it("omits text when sending uploads alone", async () => {
		const calls = stubFetch(answers({ messageId: "m1" }, 202));
		await sendFollowUp("d1", "a1", "", "m1", ["u1"], false);
		expect(calls[0].body).toMatchObject({ messageId: "m1", uploads: ["u1"], pasted: false });
		expect(calls[0].body).not.toHaveProperty("text");
	});
});
