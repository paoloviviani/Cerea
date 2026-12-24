import { describe, expect, it } from "vitest";
import { AgentTimeline } from "#lib/code/agentTimeline.ts";
import type { Message } from "#lib/types/Message.ts";
import { consumeAgentUpdates } from "./consumeAgentUpdates.ts";

describe("consumeAgentUpdates on reactive messages", () => {
	it("keeps the held object of an update that did not change", async () => {
		const timeline = new AgentTimeline();
		const messages = $state<Message[]>([]);
		const paint = () =>
			consumeAgentUpdates(
				(async function* () {
					yield* timeline.flush();
				})(),
				messages,
				{ isAborted: () => false, onAbort: () => {}, onTurnEvent: () => {} }
			);
		timeline.apply("message", {
			message: {
				id: "a1",
				role: "assistant",
				createdAt: "2026-01-01T00:00:00.000Z",
				files: [],
				parts: [{ id: "p", type: "text", text: "Look", complete: false }],
				updates: [
					{
						type: "tool",
						subtype: "call",
						id: "t1",
						afterPart: 1,
						tool: { uuid: "t1", call: { name: "bash", parameters: {} } },
					},
				],
			},
		});
		await paint();
		const tool = () => messages[0].updates?.find((u) => u.type === "tool");
		const first = tool();
		for (const text of [" here", " now"]) {
			timeline.apply("partDelta", { messageId: "a1", id: "p", text });
			await paint();
			expect(tool()).toBe(first);
		}
		expect(messages[0].content).toBe("Look here now");
	});
});
