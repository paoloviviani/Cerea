import { describe, expect, it, vi } from "vitest";

const create = vi.hoisted(() => vi.fn());

vi.mock("openai", async (importOriginal) => ({
	...(await importOriginal<typeof import("openai")>()),
	OpenAI: class {
		chat = { completions: { create } };
		completions = { create };
	},
}));

const { endpointOai } = await import("./endpointOai");

async function sentHeaders(
	completion: "chat_completions" | "completions",
	streamingSupported: boolean,
	conversationId?: string
): Promise<Record<string, string>> {
	create.mockReset();
	create.mockResolvedValue(
		streamingSupported
			? (async function* () {})()
			: { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }
	);
	const endpoint = await endpointOai({
		type: "openai",
		completion,
		streamingSupported,
		model: { id: "m", name: "m", parameters: {}, chatPromptRender: () => "hi" },
	});
	await endpoint({
		messages: [{ from: "user", content: "hi" }],
		locals: undefined,
		...(conversationId ? { conversationId } : {}),
	} as never);
	return create.mock.calls[0][1].headers;
}

describe.each([
	["streaming chat", "chat_completions", true],
	["non-streaming chat", "chat_completions", false],
	["completions", "completions", true],
] as const)("the session header of a %s request", (_name, completion, streaming) => {
	it("names the conversation", async () => {
		const headers = await sentHeaders(completion, streaming, "c0c0c0c0c0c0c0c0c0c0c0c0");
		expect(headers["x-session-id"]).toBe("c0c0c0c0c0c0c0c0c0c0c0c0");
	});

	it("is absent without a conversation", async () => {
		expect(await sentHeaders(completion, streaming)).not.toHaveProperty("x-session-id");
	});
});
