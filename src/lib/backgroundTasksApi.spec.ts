/** The side pane's calls to the public API: what each answer means to it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	archiveSubAgent,
	deleteChatTask,
	getChatTask,
	getSubAgentTranscript,
	listChatTasks,
	moveSubAgentToBackground,
} from "./backgroundTasksApi.ts";

afterEach(() => vi.unstubAllGlobals());

type Request = { url: string; method: string; body: unknown };
function stub(answer: (request: Request) => Response) {
	const requests: Request[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			const request = {
				url: String(url),
				method: init?.method ?? "GET",
				body: init?.body ? JSON.parse(String(init.body)) : null,
			};
			requests.push(request);
			return answer(request);
		})
	);
	return requests;
}
const refusal = (status: number) => () => Response.json({ code: "x", detail: "no" }, { status });

const subAgent = {
	uuid: "s 1",
	messageId: "m",
	title: "Look",
	model: "a",
	kind: "research",
	status: "done",
	truncated: false,
	createdAt: "2026-12-01T10:00:00.000Z",
	updatedAt: "2026-12-01T10:00:01.234Z",
};
const entry = (text: string) => ({ kind: "wrote", text });

describe("background tasks", () => {
	it("lists every page", async () => {
		stub(({ url }) =>
			Response.json(
				url.includes("cursor=n")
					? { items: [{ id: "b" }], nextCursor: null }
					: { items: [{ id: "a" }], nextCursor: "n" }
			)
		);
		expect((await listChatTasks("c")).map((t) => t.id)).toEqual(["a", "b"]);
	});

	it("reads a task with its whole thread and how it ended", async () => {
		stub(({ url }) =>
			Response.json({
				task: { id: "t", title: "Sky" },
				result: "Blue",
				transcript: url.includes("cursor=n")
					? { items: [entry("two")], nextCursor: null }
					: { items: [entry("one")], nextCursor: "n" },
			})
		);
		expect(await getChatTask("c", "t")).toEqual({
			id: "t",
			title: "Sky",
			result: "Blue",
			thread: [entry("one"), entry("two")],
		});
	});

	it("takes a missing one as deleted, and a working one as busy", async () => {
		stub(refusal(404));
		expect(await deleteChatTask("c", "t")).toBe("ok");
		stub(refusal(409));
		expect(await deleteChatTask("c", "t")).toBe("busy");
		stub(refusal(500));
		await expect(deleteChatTask("c", "t")).rejects.toThrow();
	});
});

describe("sub-agents", () => {
	it("reads a transcript with its times as dates, and asks again with what it holds", async () => {
		const requests = stub(({ url }) =>
			Response.json({
				subAgent,
				transcript: { items: [], nextCursor: null },
				...(url.includes("since=") ? { unchanged: true } : {}),
			})
		);
		const first = await getSubAgentTranscript("c", "s 1");
		expect(first).toMatchObject({ preset: "research", entries: [] });
		const held = (first as { updatedAt: Date }).updatedAt;
		expect(held).toEqual(new Date(subAgent.updatedAt));
		expect(await getSubAgentTranscript("c", "s 1", held)).toBe("unchanged");
		expect(requests[1].url).toBe(
			"/api/v3/conversations/c/subagents/s%201?limit=2000&since=2026-12-01T10%3A00%3A01.234Z"
		);
	});

	it("has nothing where nothing was kept, and fails on anything else", async () => {
		stub(refusal(404));
		expect(await getSubAgentTranscript("c", "s")).toBeNull();
		stub(refusal(401));
		await expect(getSubAgentTranscript("c", "s")).rejects.toThrow();
	});

	it("says why one was not moved to the background", async () => {
		for (const [status, answer] of [
			[404, "gone"],
			[409, "limit"],
			[401, "failed"],
		] as const) {
			stub(refusal(status));
			expect(await moveSubAgentToBackground("c", "s")).toBe(answer);
		}
		stub(() => new Response(null, { status: 204 }));
		expect(await moveSubAgentToBackground("c", "s")).toBe("ok");
	});

	it("is archived with a PATCH", async () => {
		const requests = stub(() => new Response(null, { status: 204 }));
		expect(await archiveSubAgent("c", "s", true)).toBe("ok");
		expect(requests[0]).toEqual({
			url: "/api/v3/conversations/c/subagents/s",
			method: "PATCH",
			body: { archived: true },
		});
	});
});
