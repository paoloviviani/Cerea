import { describe, expect, it, vi } from "vitest";
import { load } from "./+page";

const conversation = {
	id: "c1",
	title: "Chat",
	model: "m",
	rootMessageId: "u",
	updatedAt: "2026-01-02T03:04:05.000Z",
	knowledgeBases: [],
};
const message = {
	id: "u",
	role: "user",
	children: [],
	parts: [{ id: "p", type: "text", text: "Hi", complete: true }],
	updates: [],
	files: [],
	createdAt: "2026-01-02T03:04:05.000Z",
	updatedAt: "2026-01-02T03:04:05.000Z",
};

function run(fetch: typeof globalThis.fetch) {
	return (load as (event: unknown) => Promise<{ messages: { content: string }[] }>)({
		params: { id: "c1" },
		depends: () => {},
		fetch,
		url: new URL("https://chat.example/conversation/c1"),
	});
}

describe("loading a chat", () => {
	it("reads the conversation, and only then all its messages", async () => {
		const asked: string[] = [];
		let open = 0;
		const data = await run(
			vi.fn(async (input: RequestInfo | URL) => {
				expect(open).toBe(0);
				open++;
				asked.push(String(input));
				await new Promise((resolve) => setTimeout(resolve, 5));
				open--;
				return Response.json(
					String(input).includes("/messages") ? { items: [message] } : conversation
				);
			}) as never
		);
		// Absolute, so that it works while the server renders.
		expect(asked).toEqual([
			"https://chat.example/api/v3/conversations/c1",
			"https://chat.example/api/v3/conversations/c1/messages?all=true",
		]);
		expect(data.messages.map((m) => m.content)).toEqual(["Hi"]);
	});

	it.each([
		["a chat that is missing or another user's", 404],
		["a signed-out page", 401],
	])("goes home for %s", async (_, status) => {
		await expect(
			run(vi.fn(async () => Response.json({ detail: "no" }, { status })) as never)
		).rejects.toMatchObject({ status: 302, location: "/" });
	});
});
