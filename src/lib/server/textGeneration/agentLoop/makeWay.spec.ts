/** Which runs make way for a waiting message (ADR 0172), and when the chat turn does not. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { pictureMessages } from "../mcp/pictureMessages";

const waiting = vi.hoisted(() => vi.fn());
vi.mock("#lib/server/generation/waitingMessages.ts", () => ({ reserveForReply: waiting }));

const { buildTurnPolicy } = await import("./turnPolicy");
const { buildSubAgentPolicy } = await import("./subAgentPolicy");

const thread: ChatCompletionMessageParam[] = [{ role: "tool", tool_call_id: "c", content: "ran" }];
const onMadeWay = vi.fn();

function turn() {
	const policy = buildTurnPolicy({
		conversationId: new ObjectId(),
		messageId: "reply",
		builtinTools: [],
		onMadeWay,
	} as unknown as Parameters<typeof buildTurnPolicy>[0]);
	const state = { round: 1 } as Parameters<NonNullable<typeof policy.makeWay>["due"]>[0];
	return (messages = thread) => policy.makeWay?.due(state, messages);
}

beforeEach(() => {
	waiting.mockReset().mockResolvedValue(true);
	onMadeWay.mockReset();
});

describe("the chat turn making way", () => {
	it("completes the run and says so when a message waits, and not otherwise", async () => {
		expect(await turn()()).toBe("completed");
		expect(onMadeWay).toHaveBeenCalledTimes(1);

		waiting.mockResolvedValue(false);
		expect(await turn()()).toBeUndefined();
		expect(onMadeWay).toHaveBeenCalledTimes(1);
	});

	it("goes on when the looking fails", async () => {
		waiting.mockRejectedValue(new Error("no database"));

		expect(await turn()()).toBeUndefined();
		expect(onMadeWay).not.toHaveBeenCalled();
	});

	it("lets the model see the pictures a tool just returned, once: they are not replayed", async () => {
		const pictures = pictureMessages([
			{ id: "c", name: "look_doc", images: [{ label: "page 1", mime: "image/png", base64: "aa" }] },
		]);

		const due = turn();

		expect(await due([...thread, ...pictures])).toBeUndefined();
		expect(waiting).not.toHaveBeenCalled();
		// A run that looks at page after page makes way all the same.
		expect(await due([...thread, ...pictures])).toBe("completed");
	});
});

describe("a sub-agent's run", () => {
	it("makes way for nothing", () => {
		const tool = {
			name: "noop",
			definition: { type: "function", function: { name: "noop", parameters: {} } },
		};
		const policy = buildSubAgentPolicy({
			spec: { label: "helper", allowedTools: new Set(["noop"]), failure: {}, stop: {} },
			ctx: {},
			deps: { hostBuiltinTools: [tool], mcpTools: [], servers: [], mapping: {} },
			browserLeases: {},
			systemContent: "system",
		} as unknown as Parameters<typeof buildSubAgentPolicy>[0]);

		expect(policy).not.toHaveProperty("error");
		expect(policy).not.toHaveProperty("makeWay");
	});
});
