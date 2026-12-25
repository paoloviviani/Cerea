/**
 * A turn stores which links of its answer the chat never saw, and `/api/v3` publishes them. The
 * real route, pipeline and Mongo; only the upstream is scripted.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import {
	cleanupTestData,
	createTestConversation,
	createTestUser,
} from "#lib/server/api/__tests__/testHelpers.ts";
import { streamFor } from "#lib/server/textGeneration/__tests__/replayHarness.ts";
import { publishMessage } from "#lib/server/api/v3/serialize/message.ts";
import { storedMessage } from "#lib/utils/apiReply.ts";

const mocks = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("openai", async (importOriginal) => ({
	...(await importOriginal<typeof import("openai")>()),
	OpenAI: class {
		chat = { completions: { create: mocks.create } };
	},
}));

// A connector the assistant could load: its line is in the system prompt, nothing else holds it.
vi.mock("#lib/server/mcp/selection.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/mcp/selection.ts")>()),
	mcpLocalsFor: async () => ({
		servers: [],
		connectors: [
			{
				key: "base:docs",
				name: "docs",
				summary: "The catalogue is at https://site.org/catalogue.",
				toolNames: [],
				alwaysLoaded: false,
			},
		],
		blocked: [],
		loadedKeys: [],
		unavailable: [],
	}),
}));

const { POST } = await import("../../../routes/conversation/[id]/+server");

beforeAll(async () => {
	await ready;
});
afterEach(cleanupTestData);

describe("the links of a turn's answer", () => {
	it("are checked, stored and published", async () => {
		const { locals } = await createTestUser();
		const rootId = crypto.randomUUID();
		const now = new Date();
		const conv = await createTestConversation(locals, {
			model: "test-org/test-model",
			title: "t",
			preprompt: "The manual is at https://site.org/manual.",
			rootMessageId: rootId,
			messages: [
				{
					id: rootId,
					from: "system",
					content: "",
					ancestors: [],
					children: [],
					createdAt: now,
					updatedAt: now,
				},
			],
		});
		mocks.create.mockImplementation(async () =>
			streamFor({
				content:
					"[u](https://site.org/given) [m](https://site.org/manual) [c](https://site.org/catalogue) " +
					"[i](https://site.org/invented)",
			})
		);

		const form = new FormData();
		form.set("data", JSON.stringify({ inputs: "read site.org/given", id: rootId }));
		const response = await POST({
			request: new Request(`http://localhost/conversation/${conv._id}`, {
				method: "POST",
				body: form,
			}),
			locals,
			params: { id: conv._id.toString() },
			getClientAddress: () => "127.0.0.1",
		} as never);
		const reader = response.body?.getReader();
		for (;;) if (!reader || (await reader.read()).done) break;

		const stored = await collections.conversations.findOne({ _id: conv._id });
		const answer = stored?.messages.find((m) => m.from === "assistant");
		expect(answer?.unseenLinks).toEqual(["https://site.org/invented"]);
		if (!answer) return;

		const published = await publishMessage({
			message: answer,
			parentId: undefined,
			children: [],
			status: "done",
			eventNumber: undefined,
			files: { ofMessage: async () => [] } as never,
			pruned: new Set(),
		});
		expect(published?.unseenLinks).toEqual(["https://site.org/invented"]);
		if (published) {
			expect(storedMessage(published).unseenLinks).toEqual(["https://site.org/invented"]);
		}
	});
});
